/**
 * Proxy line parsing.
 *
 * Providers hand out the same four facts (host, port, user, password) in at least five
 * shapes, and a list pasted from two providers usually mixes them. Everything downstream
 * works on one normalised object, so every shape is decided here, once.
 *
 *   host:port
 *   host:port:user:pass
 *   user:pass:host:port
 *   user:pass@host:port
 *   host:port@user:pass
 *   http://user:pass@host:port     (also https://, socks5://, socks5h://)
 */

const PROTOCOLS = new Set(["http", "https", "socks5", "socks5h"]);

export class ParseError extends Error {
  constructor(message, line) {
    super(message);
    this.name = "ParseError";
    this.line = line;
  }
}

function isPort(s) {
  if (!/^\d{1,5}$/.test(s)) return false;
  const n = Number(s);
  return n >= 1 && n <= 65535;
}

function isHost(s) {
  // A hostname or IPv4 address. Requiring a dot or a letter keeps a bare number
  // (which is far more likely to be a port or a numeric username) from matching.
  return /^[a-z0-9.-]+$/i.test(s) && /[a-z.]/i.test(s);
}

function hostPort(s) {
  const i = s.lastIndexOf(":");
  if (i <= 0) return null;
  const host = s.slice(0, i);
  const port = s.slice(i + 1);
  return isHost(host) && isPort(port) ? { host, port } : null;
}

function creds(s) {
  const i = s.indexOf(":");
  // Passwords may contain ":" — only the first one separates user from password.
  return i === -1 ? [s, ""] : [s.slice(0, i), s.slice(i + 1)];
}

function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Parse one line. Returns null for blank lines and #comments, throws ParseError for
 * anything it cannot read, so a typo is reported instead of silently skipped.
 */
export function parseProxy(line, defaultProtocol = "http") {
  const raw = String(line).trim();
  if (!raw || raw.startsWith("#")) return null;

  let protocol = defaultProtocol;
  let rest = raw;
  const scheme = /^([a-z0-9]+):\/\//i.exec(raw);
  if (scheme) {
    protocol = scheme[1].toLowerCase();
    rest = raw.slice(scheme[0].length);
  }
  if (!PROTOCOLS.has(protocol)) throw new ParseError(`unsupported protocol "${protocol}"`, raw);
  rest = rest.replace(/\/+$/, "");

  let host;
  let port;
  let user;
  let pass;

  const at = rest.lastIndexOf("@");
  if (at !== -1) {
    const left = rest.slice(0, at);
    const right = rest.slice(at + 1);
    const hpRight = hostPort(right);
    const hpLeft = hpRight ? null : hostPort(left);
    if (hpRight) {
      ({ host, port } = hpRight);
      [user, pass] = creds(left);
    } else if (hpLeft) {
      ({ host, port } = hpLeft);
      [user, pass] = creds(right);
    } else {
      throw new ParseError("could not find host:port", raw);
    }
    if (scheme) {
      user = decode(user);
      pass = decode(pass);
    }
  } else {
    const parts = rest.split(":");
    if (parts.length === 2 && isHost(parts[0]) && isPort(parts[1])) {
      [host, port] = parts;
    } else if (parts.length >= 4 && isHost(parts[0]) && isPort(parts[1])) {
      host = parts[0];
      port = parts[1];
      user = parts[2];
      pass = parts.slice(3).join(":");
    } else if (parts.length >= 4 && isHost(parts.at(-2)) && isPort(parts.at(-1))) {
      host = parts.at(-2);
      port = parts.at(-1);
      user = parts[0];
      pass = parts.slice(1, -2).join(":");
    } else {
      throw new ParseError("expected host:port or host:port:user:pass", raw);
    }
  }

  return {
    protocol: protocol === "socks5h" ? "socks5" : protocol,
    host,
    port: Number(port),
    user: user || undefined,
    pass: user ? pass : undefined,
    raw,
  };
}

/** Parse many lines. Bad lines are collected, not thrown, so one typo never hides the rest. */
export function parseList(text, defaultProtocol = "http") {
  const proxies = [];
  const errors = [];
  text.split(/\r?\n/).forEach((line, i) => {
    try {
      const p = parseProxy(line, defaultProtocol);
      if (p) proxies.push(p);
    } catch (e) {
      if (e instanceof ParseError) errors.push({ line: i + 1, text: e.line, message: e.message });
      else throw e;
    }
  });
  return { proxies, errors };
}

/**
 * Write a proxy back out.
 *   "raw"      the line exactly as it was given
 *   "hostport" host:port:user:pass   (what most bots import)
 *   "url"      protocol://user:pass@host:port
 */
export function formatProxy(p, style = "raw") {
  if (style === "raw") return p.raw;
  const auth = p.user !== undefined;
  if (style === "hostport") return auth ? `${p.host}:${p.port}:${p.user}:${p.pass}` : `${p.host}:${p.port}`;
  if (style === "url") {
    const cred = auth ? `${encodeURIComponent(p.user)}:${encodeURIComponent(p.pass)}@` : "";
    return `${p.protocol}://${cred}${p.host}:${p.port}`;
  }
  throw new Error(`unknown format "${style}"`);
}

/** host:port only — what is safe to print. Credentials never reach the terminal. */
export function label(p) {
  return `${p.host}:${p.port}`;
}
