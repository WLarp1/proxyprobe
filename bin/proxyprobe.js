#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";
import { parseList, formatProxy } from "../src/parse.js";
import { probe, DEFAULT_TARGET } from "../src/probe.js";
import { pool, summarize, table, json, csv } from "../src/report.js";

const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

const HELP = `proxyprobe ${pkg.version} — check a list of proxies: up or down, how fast, which exit IP.

Usage
  proxyprobe [options] <file ...>
  cat proxies.txt | proxyprobe [options]

Accepted line formats (mix freely, # starts a comment)
  host:port                 host:port:user:pass        user:pass:host:port
  user:pass@host:port       host:port@user:pass        socks5://user:pass@host:port

Options
  -c, --concurrency <n>     proxies checked at once            (default 50)
  -t, --timeout <ms>        give up on one proxy after this    (default 10000)
  -p, --protocol <p>        for lines without a scheme: http | socks5   (default http)
      --target <url>        what to fetch through each proxy
                            (default ${DEFAULT_TARGET})
      --slow <ms>           mark working proxies slower than this as SLOW
  -o, --out <file>          write the working proxies to a file, fastest first
      --format <f>          line format for --out: raw | hostport | url   (default raw)
      --json                print results as JSON
      --csv                 print results as CSV
  -q, --quiet               summary only
      --no-color            plain output (also honours NO_COLOR)
  -h, --help
  -v, --version

Credentials are never printed — reports show host:port only.
Exit code: 0 if at least one proxy works, 1 if none do, 2 on bad usage.`;

function fail(message) {
  process.stderr.write(`proxyprobe: ${message}\nTry "proxyprobe --help".\n`);
  process.exit(2);
}

function int(value, name, min = 1) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) fail(`--${name} must be a whole number of at least ${min}`);
  return n;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      concurrency: { type: "string", short: "c", default: "50" },
      timeout: { type: "string", short: "t", default: "10000" },
      protocol: { type: "string", short: "p", default: "http" },
      target: { type: "string", default: DEFAULT_TARGET },
      slow: { type: "string" },
      out: { type: "string", short: "o" },
      format: { type: "string", default: "raw" },
      json: { type: "boolean", default: false },
      csv: { type: "boolean", default: false },
      quiet: { type: "boolean", short: "q", default: false },
      "no-color": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
} catch (e) {
  fail(e.message);
}
const { values: opt, positionals: files } = args;

if (opt.help) {
  console.log(HELP);
  process.exit(0);
}
if (opt.version) {
  console.log(pkg.version);
  process.exit(0);
}

const concurrency = int(opt.concurrency, "concurrency");
const timeoutMs = int(opt.timeout, "timeout", 100);
const slowMs = opt.slow ? int(opt.slow, "slow") : undefined;
if (!["http", "socks5"].includes(opt.protocol)) fail('--protocol must be "http" or "socks5"');
if (!["raw", "hostport", "url"].includes(opt.format)) fail('--format must be "raw", "hostport" or "url"');
if (opt.json && opt.csv) fail("choose one of --json or --csv");
try {
  if (!/^https?:$/.test(new URL(opt.target).protocol)) throw new Error();
} catch {
  fail("--target must be an http:// or https:// URL");
}

let text;
if (files.length) {
  try {
    text = (await Promise.all(files.map((f) => readFile(f, "utf8")))).join("\n");
  } catch (e) {
    fail(e.code === "ENOENT" ? `no such file: ${e.path}` : e.message);
  }
} else if (!process.stdin.isTTY) {
  text = await readStdin();
} else {
  console.log(HELP);
  process.exit(2);
}

const { proxies, errors } = parseList(text, opt.protocol);
for (const e of errors) process.stderr.write(`skipped line ${e.line}: ${e.message}\n`);
if (!proxies.length) fail("no proxies found in the input");

const machine = opt.json || opt.csv;
const color = !opt["no-color"] && !process.env.NO_COLOR && process.stdout.isTTY && !machine;
const showProgress = process.stderr.isTTY && !machine;

const start = performance.now();
const results = await pool(
  proxies,
  concurrency,
  (p) => probe(p, { target: opt.target, timeoutMs }),
  showProgress ? (done, total) => process.stderr.write(`\rchecking ${done}/${total}`) : undefined,
);
if (showProgress) process.stderr.write("\r\x1b[K");
const summary = summarize(results, performance.now() - start);

if (opt.json) console.log(json(results, summary));
else if (opt.csv) console.log(csv(results));
else console.log(table(results, summary, { color, quiet: opt.quiet, slowMs }));

if (opt.out) {
  const keep = results
    .filter((r) => r.ok && !(slowMs && r.ms > slowMs))
    .sort((a, b) => a.ms - b.ms)
    .map((r) => formatProxy(r.proxy, opt.format));
  await writeFile(opt.out, keep.length ? `${keep.join("\n")}\n` : "");
  process.stderr.write(`wrote ${keep.length} working prox${keep.length === 1 ? "y" : "ies"} to ${opt.out}\n`);
}

process.exit(summary.working > 0 ? 0 : 1);
