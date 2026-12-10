import net from "node:net";
import tls from "node:tls";
import { performance } from "node:perf_hooks";
import { SocketReader } from "./reader.js";

/**
 * Cloudflare's trace endpoint: tiny, fast from everywhere, and it reports the address it
 * saw (ip=), the visitor's country (loc=) and the data centre that answered (colo=). That is
 * everything a proxy check needs in a few hundred bytes, from a neutral site.
 */
export const DEFAULT_TARGET = "https://www.cloudflare.com/cdn-cgi/trace";

const USER_AGENT = "proxyprobe (+https://github.com/WLarp1/proxyprobe)";

/** Every failure ends up as one of these short codes, so results can be grouped and counted. */
export const ERROR_HELP = {
  TIMEOUT: "no answer before the timeout",
  REFUSED: "proxy refused the connection (wrong port, or it is down)",
  DNS: "proxy hostname does not resolve",
  UNREACHABLE: "no route to the proxy",
  RESET: "connection was reset",
  CLOSED: "proxy closed the connection",
  AUTH: "username or password rejected",
  PAYMENT: "402 Payment Required (plan expired or out of data)",
  PROXY: "proxy answered with an error",
  SOCKS: "SOCKS proxy could not reach the target",
  TLS: "TLS handshake with the target failed",
  TARGET: "target answered with an error status",
  BAD_RESPONSE: "response was not valid HTTP",
  ERROR: "unexpected error",
};

class ProbeError extends Error {
  constructor(code, message) {
    super(message ?? ERROR_HELP[code]);
    this.code = code;
  }
}

function classify(err) {
  if (err instanceof ProbeError) return err;
  const code = err?.code ?? "";
  const known = {
    ECONNREFUSED: "REFUSED",
    ENOTFOUND: "DNS",
    EAI_AGAIN: "DNS",
    EHOSTUNREACH: "UNREACHABLE",
    ENETUNREACH: "UNREACHABLE",
    ECONNRESET: "RESET",
    EPIPE: "RESET",
    CLOSED: "CLOSED",
    BAD_RESPONSE: "BAD_RESPONSE",
  };
  if (known[code]) return new ProbeError(known[code], code === "CLOSED" ? undefined : err.message);
  if (code.startsWith("ERR_SSL") || code.startsWith("ERR_TLS") || /certificate|ssl|tls/i.test(err?.message ?? "")) {
    return new ProbeError("TLS", err.message);
  }
  return new ProbeError("ERROR", err?.message ?? String(err));
}

function tcpConnect(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    socket.setNoDelay(true);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

function basicAuth(p) {
  return Buffer.from(`${p.user}:${p.pass ?? ""}`).toString("base64");
}

async function httpConnect(socket, proxy, host, port) {
  const auth = proxy.user !== undefined ? `Proxy-Authorization: Basic ${basicAuth(proxy)}\r\n` : "";
  socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}User-Agent: ${USER_AGENT}\r\n\r\n`);
  const reader = new SocketReader(socket);
  const head = (await reader.readUntil("\r\n\r\n")).toString("latin1");
  const status = Number(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(head)?.[1]);
  if (!status) throw new ProbeError("BAD_RESPONSE", "proxy did not answer with HTTP");
  if (status === 407) throw new ProbeError("AUTH");
  if (status === 402) throw new ProbeError("PAYMENT");
  if (status < 200 || status >= 300) throw new ProbeError("PROXY", `proxy answered ${head.split("\r\n")[0].trim()}`);
  return reader.detach();
}

const SOCKS_REPLIES = {
  1: "general SOCKS server failure",
  2: "connection not allowed by ruleset",
  3: "network unreachable",
  4: "host unreachable",
  5: "connection refused by target",
  6: "TTL expired",
  7: "command not supported",
  8: "address type not supported",
};

async function socks5Connect(socket, proxy, host, port) {
  const reader = new SocketReader(socket);
  const auth = proxy.user !== undefined;

  // Greeting: offer "no auth", plus "username/password" when we have credentials.
  socket.write(Buffer.from(auth ? [5, 2, 0, 2] : [5, 1, 0]));
  const [version, method] = await reader.read(2);
  if (version !== 5) throw new ProbeError("BAD_RESPONSE", "not a SOCKS5 proxy");
  if (method === 0xff) throw new ProbeError("AUTH", "SOCKS proxy accepted none of our auth methods");

  if (method === 2) {
    const user = Buffer.from(proxy.user ?? "");
    const pass = Buffer.from(proxy.pass ?? "");
    if (user.length > 255 || pass.length > 255) throw new ProbeError("AUTH", "SOCKS credentials are limited to 255 bytes");
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
    const [, status] = await reader.read(2);
    if (status !== 0) throw new ProbeError("AUTH");
  }

  // CONNECT by domain name, so DNS is resolved at the proxy (what socks5h means).
  const name = Buffer.from(host);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 0xff])]));
  const [, rep, , atyp] = await reader.read(4);
  if (rep !== 0) throw new ProbeError("SOCKS", SOCKS_REPLIES[rep] ?? `SOCKS error ${rep}`);
  const addrLen = atyp === 1 ? 4 : atyp === 4 ? 16 : (await reader.read(1))[0];
  await reader.read(addrLen + 2);
  return reader.detach();
}

function decodeChunked(buf) {
  const parts = [];
  let i = 0;
  while (i < buf.length) {
    const eol = buf.indexOf("\r\n", i);
    if (eol === -1) break;
    const size = parseInt(buf.subarray(i, eol).toString("latin1"), 16);
    if (!size) break;
    parts.push(buf.subarray(eol + 2, eol + 2 + size));
    i = eol + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

/** Pull the exit IP and location out of whatever the target returned. */
export function parseExit(body) {
  const text = body.trim();
  const kv = Object.fromEntries(
    text
      .split("\n")
      .map((l) => l.split("="))
      .filter((p) => p.length === 2),
  );
  if (kv.ip) return { ip: kv.ip, country: kv.loc, colo: kv.colo };
  try {
    const j = JSON.parse(text);
    const ip = j.ip ?? j.origin ?? j.query ?? j.address;
    if (ip) return { ip: String(ip).split(",")[0].trim(), country: j.country_code ?? j.countryCode ?? j.country };
  } catch {
    /* not JSON */
  }
  if (/^[0-9a-f.:]+$/i.test(text) && text.length <= 45) return { ip: text };
  return {};
}

/**
 * Check one proxy end to end: connect, tunnel through it, fetch the target, and time each step.
 * Never throws — a failure is a result with ok:false and a short error code.
 */
export async function probe(proxy, { target = DEFAULT_TARGET, timeoutMs = 10_000 } = {}) {
  const url = new URL(target);
  const secure = url.protocol === "https:";
  const port = Number(url.port) || (secure ? 443 : 80);
  const start = performance.now();
  const since = () => Math.round(performance.now() - start);
  const timings = {};
  const sockets = [];

  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ProbeError("TIMEOUT", `no answer in ${timeoutMs} ms`)), timeoutMs);
  });

  const run = async () => {
    let socket = await tcpConnect(proxy.host, proxy.port);
    sockets.push(socket);
    timings.connect = since();

    socket =
      proxy.protocol === "socks5"
        ? await socks5Connect(socket, proxy, url.hostname, port)
        : await httpConnect(socket, proxy, url.hostname, port);
    timings.tunnel = since();

    if (secure) {
      socket = await new Promise((resolve, reject) => {
        const t = tls.connect({ socket, servername: url.hostname, ALPNProtocols: ["http/1.1"] });
        sockets.push(t);
        t.once("secureConnect", () => {
          t.off("error", reject);
          resolve(t);
        });
        t.once("error", reject);
      });
      timings.tls = since();
    }

    socket.write(
      `GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nUser-Agent: ${USER_AGENT}\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
    );
    const reader = new SocketReader(socket);
    const head = (await reader.readUntil("\r\n\r\n")).toString("latin1");
    timings.firstByte = since();
    const status = Number(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(head)?.[1]);
    if (!status) throw new ProbeError("BAD_RESPONSE", "target did not answer with HTTP");

    const length = Number(/\r\ncontent-length:\s*(\d+)/i.exec(`\r\n${head}`)?.[1]);
    let body = Number.isFinite(length) ? await reader.read(length) : await reader.readToEnd();
    if (/\r\ntransfer-encoding:\s*chunked/i.test(`\r\n${head}`)) body = decodeChunked(body);
    timings.total = since();

    if (status >= 400) throw new ProbeError("TARGET", `target answered ${status}`);
    return { status, ...parseExit(body.toString("utf8")) };
  };

  try {
    const out = await Promise.race([run(), deadline]);
    return { ok: true, proxy, ms: timings.total, timings, ...out };
  } catch (err) {
    const e = classify(err);
    return { ok: false, proxy, ms: since(), timings, error: e.code, message: e.message };
  } finally {
    clearTimeout(timer);
    for (const s of sockets) s.destroy();
  }
}
