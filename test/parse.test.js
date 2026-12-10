import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProxy, parseList, formatProxy, label } from "../src/parse.js";

const full = { protocol: "http", host: "203.0.113.7", port: 8080, user: "alice", pass: "s3cret" };

test("reads every common line format the same way", () => {
  for (const line of [
    "203.0.113.7:8080:alice:s3cret",
    "alice:s3cret:203.0.113.7:8080",
    "alice:s3cret@203.0.113.7:8080",
    "203.0.113.7:8080@alice:s3cret",
    "http://alice:s3cret@203.0.113.7:8080",
    "http://alice:s3cret@203.0.113.7:8080/",
  ]) {
    const { raw, ...p } = parseProxy(line);
    assert.deepEqual(p, full, line);
    assert.equal(raw, line);
  }
});

test("host:port without credentials", () => {
  const p = parseProxy("gw.example.net:3128");
  assert.equal(p.host, "gw.example.net");
  assert.equal(p.port, 3128);
  assert.equal(p.user, undefined);
  assert.equal(p.pass, undefined);
});

test("passwords may contain colons", () => {
  assert.equal(parseProxy("203.0.113.7:8080:alice:a:b:c").pass, "a:b:c");
  assert.equal(parseProxy("alice:a:b:c@203.0.113.7:8080").pass, "a:b:c");
});

test("long provider usernames survive intact", () => {
  const p = parseProxy("gw.example.net:5555:pool-res-country-us-session-123-ttl-30:pw");
  assert.equal(p.user, "pool-res-country-us-session-123-ttl-30");
});

test("URL form is percent-decoded", () => {
  const p = parseProxy("socks5://al%40ice:p%3Ass@203.0.113.7:1080");
  assert.equal(p.protocol, "socks5");
  assert.equal(p.user, "al@ice");
  assert.equal(p.pass, "p:ss");
});

test("socks5h is treated as socks5 (DNS is always resolved at the proxy)", () => {
  assert.equal(parseProxy("socks5h://203.0.113.7:1080").protocol, "socks5");
});

test("default protocol applies only to lines without a scheme", () => {
  assert.equal(parseProxy("203.0.113.7:1080", "socks5").protocol, "socks5");
  assert.equal(parseProxy("http://203.0.113.7:1080", "socks5").protocol, "http");
});

test("blank lines and comments are skipped, not errors", () => {
  assert.equal(parseProxy(""), null);
  assert.equal(parseProxy("   "), null);
  assert.equal(parseProxy("# my list"), null);
});

test("bad lines are reported with their line number", () => {
  const { proxies, errors } = parseList("203.0.113.7:8080\nnot a proxy\n\n203.0.113.7:99999\nftp://203.0.113.7:21");
  assert.equal(proxies.length, 1);
  assert.deepEqual(
    errors.map((e) => e.line),
    [2, 4, 5],
  );
  assert.match(errors[2].message, /unsupported protocol/);
});

test("formatProxy converts between formats", () => {
  const p = parseProxy("alice:s3cret@203.0.113.7:8080");
  assert.equal(formatProxy(p, "raw"), "alice:s3cret@203.0.113.7:8080");
  assert.equal(formatProxy(p, "hostport"), "203.0.113.7:8080:alice:s3cret");
  assert.equal(formatProxy(p, "url"), "http://alice:s3cret@203.0.113.7:8080");
  assert.equal(formatProxy(parseProxy("203.0.113.7:8080"), "hostport"), "203.0.113.7:8080");
});

test("label never includes credentials", () => {
  assert.equal(label(parseProxy("203.0.113.7:8080:alice:s3cret")), "203.0.113.7:8080");
});
