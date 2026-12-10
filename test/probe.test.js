/**
 * End-to-end tests against real sockets, all on 127.0.0.1: a tiny target that answers like
 * Cloudflare's trace endpoint, an HTTP CONNECT proxy and a SOCKS5 proxy. No internet needed.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { probe, parseExit } from "../src/probe.js";
import { summarize, csv, json } from "../src/report.js";

const USER = "alice";
const PASS = "s3cret";
const servers = [];
let target;

function listen(server) {
  servers.push(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function pipe(a, b) {
  a.pipe(b);
  b.pipe(a);
  a.on("error", () => b.destroy());
  b.on("error", () => a.destroy());
}

/** HTTP CONNECT proxy. `mode` lets one test make it misbehave. */
async function connectProxy(mode = "ok") {
  const server = http.createServer();
  server.on("connect", (req, client) => {
    const auth = req.headers["proxy-authorization"];
    const want = `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`;
    if (mode === "payment") return client.end("HTTP/1.1 402 Payment Required\r\n\r\n");
    if (mode === "hang") return;
    if (auth !== want) return client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      pipe(client, upstream);
    });
    upstream.on("error", () => client.destroy());
  });
  return listen(server);
}

/** SOCKS5 proxy with username/password auth (RFC 1928 + 1929). */
async function socksProxy() {
  const server = net.createServer((client) => {
    client.once("data", (greet) => {
      if (!greet.includes(2, 2)) return client.end(Buffer.from([5, 0xff]));
      client.write(Buffer.from([5, 2]));
      client.once("data", (a) => {
        const ulen = a[1];
        const user = a.subarray(2, 2 + ulen).toString();
        const pass = a.subarray(3 + ulen, 3 + ulen + a[2 + ulen]).toString();
        if (user !== USER || pass !== PASS) return client.end(Buffer.from([1, 1]));
        client.write(Buffer.from([1, 0]));
        client.once("data", (req) => {
          const len = req[4];
          const host = req.subarray(5, 5 + len).toString();
          const port = req.readUInt16BE(5 + len);
          const upstream = net.connect(port, host, () => {
            client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            pipe(client, upstream);
          });
          upstream.on("error", () => client.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])));
        });
      });
    });
  });
  return listen(server);
}

const proxyAt = (port, extra = {}) => ({
  protocol: "http",
  host: "127.0.0.1",
  port,
  user: USER,
  pass: PASS,
  raw: "",
  ...extra,
});

before(async () => {
  const port = await listen(
    http.createServer((req, res) => {
      if (req.url === "/chunked") {
        res.write("ip=198.51.100.9\n");
        return res.end("loc=DE\ncolo=FRA\n");
      }
      if (req.url === "/teapot") {
        res.statusCode = 418;
        return res.end("no");
      }
      res.setHeader("content-type", "text/plain");
      res.end("fl=1\nip=198.51.100.9\nts=1\nloc=US\ncolo=IAD\n");
    }),
  );
  target = `http://127.0.0.1:${port}/cdn-cgi/trace`;
});

after(() => {
  for (const s of servers) {
    s.closeAllConnections?.();
    s.close();
  }
});

test("HTTP CONNECT proxy: reports exit IP, location and timings", async () => {
  const r = await probe(proxyAt(await connectProxy()), { target });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.ip, "198.51.100.9");
  assert.equal(r.country, "US");
  assert.equal(r.colo, "IAD");
  assert.ok(r.timings.connect <= r.timings.tunnel && r.timings.tunnel <= r.timings.total);
});

test("SOCKS5 proxy with username/password", async () => {
  const r = await probe(proxyAt(await socksProxy(), { protocol: "socks5" }), { target });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.ip, "198.51.100.9");
});

test("wrong password is AUTH, for both protocols", async () => {
  const http407 = await probe(proxyAt(await connectProxy(), { pass: "nope" }), { target });
  assert.equal(http407.error, "AUTH");
  const socks = await probe(proxyAt(await socksProxy(), { protocol: "socks5", pass: "nope" }), { target });
  assert.equal(socks.error, "AUTH");
});

test("402 from the proxy is PAYMENT (plan out of data)", async () => {
  const r = await probe(proxyAt(await connectProxy("payment")), { target });
  assert.equal(r.error, "PAYMENT");
});

test("a proxy that never answers is TIMEOUT, on time", async () => {
  const r = await probe(proxyAt(await connectProxy("hang")), { target, timeoutMs: 300 });
  assert.equal(r.error, "TIMEOUT");
  assert.ok(r.ms < 1000, `took ${r.ms} ms`);
});

test("nothing listening is REFUSED", async () => {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  const r = await probe(proxyAt(port), { target });
  assert.equal(r.error, "REFUSED");
});

test("chunked responses are decoded", async () => {
  const r = await probe(proxyAt(await connectProxy()), { target: target.replace("/cdn-cgi/trace", "/chunked") });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.country, "DE");
});

test("an error status from the target is TARGET, not a working proxy", async () => {
  const r = await probe(proxyAt(await connectProxy()), { target: target.replace("/cdn-cgi/trace", "/teapot") });
  assert.equal(r.error, "TARGET");
});

test("parseExit understands trace, JSON and bare-IP endpoints", () => {
  assert.deepEqual(parseExit("ip=1.2.3.4\nloc=GB\ncolo=LHR"), { ip: "1.2.3.4", country: "GB", colo: "LHR" });
  assert.equal(parseExit('{"origin":"1.2.3.4, 5.6.7.8"}').ip, "1.2.3.4");
  assert.equal(parseExit('{"ip":"1.2.3.4","country_code":"US"}').country, "US");
  assert.equal(parseExit("1.2.3.4\n").ip, "1.2.3.4");
  assert.deepEqual(parseExit("<html>"), {});
});

test("summary counts shared and static exits; reports never contain credentials", async () => {
  const port = await connectProxy();
  const results = await Promise.all([proxyAt(port), proxyAt(port), proxyAt(port, { pass: "x" })].map((p) => probe(p, { target })));
  const s = summarize(results, 100);
  assert.equal(s.working, 2);
  assert.equal(s.uniqueExits, 1);
  assert.equal(s.sharedExits, 2);
  assert.deepEqual(s.failures, { AUTH: 1 });
  for (const out of [csv(results), json(results, s)]) assert.ok(!out.includes(PASS));
});
