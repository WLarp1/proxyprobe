import { label } from "./parse.js";
import { ERROR_HELP } from "./probe.js";

/** Run fn over items with at most `limit` in flight; results keep the input order. */
export async function pool(items, limit, fn, onDone) {
  const results = new Array(items.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
      onDone?.(++done, items.length, results[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function percentile(sorted, p) {
  if (!sorted.length) return undefined;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/** The numbers behind the summary block — also what --json prints under "summary". */
export function summarize(results, elapsedMs) {
  const ok = results.filter((r) => r.ok);
  const latencies = ok.map((r) => r.ms).sort((a, b) => a - b);
  const exits = new Map();
  for (const r of ok) if (r.ip) exits.set(r.ip, (exits.get(r.ip) ?? 0) + 1);
  const countries = new Set(ok.map((r) => r.country).filter(Boolean));
  const failures = {};
  for (const r of results) if (!r.ok) failures[r.error] = (failures[r.error] ?? 0) + 1;
  return {
    checked: results.length,
    working: ok.length,
    failed: results.length - ok.length,
    elapsedMs: Math.round(elapsedMs),
    latency: {
      min: latencies[0],
      p50: percentile(latencies, 50),
      p90: percentile(latencies, 90),
      max: latencies.at(-1),
    },
    uniqueExits: exits.size,
    sharedExits: [...exits.values()].filter((n) => n > 1).reduce((a, n) => a + n, 0),
    staticExits: ok.filter((r) => r.ip === r.proxy.host).length,
    countries: [...countries].sort(),
    failures,
  };
}

const ESC = (code) => (s) => `\x1b[${code}m${s}\x1b[0m`;
const PLAIN = (s) => s;

export function palette(enabled) {
  return enabled
    ? { green: ESC(32), red: ESC(31), yellow: ESC(33), dim: ESC(2), bold: ESC(1) }
    : { green: PLAIN, red: PLAIN, yellow: PLAIN, dim: PLAIN, bold: PLAIN };
}

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

/** Human output: one row per proxy (working first, fastest first), then the summary. */
export function table(results, summary, { color, quiet = false, slowMs } = {}) {
  const c = palette(color);
  const lines = [];

  if (!quiet) {
    const sorted = [...results].sort((a, b) => Number(b.ok) - Number(a.ok) || a.ms - b.ms);
    const width = Math.max(14, ...sorted.map((r) => label(r.proxy).length));
    lines.push(c.dim(`${pad("", 8)}${lpad("MS", 6)}  ${pad("PROXY", width)}  ${pad("EXIT IP", 16)} LOC  DC`));
    for (const r of sorted) {
      if (r.ok) {
        const slow = slowMs && r.ms > slowMs;
        const mark = r.ip === r.proxy.host ? c.dim(" (static)") : "";
        lines.push(
          `${(slow ? c.yellow : c.green)(pad(slow ? "SLOW" : "OK", 8))}${lpad(r.ms, 6)}  ${pad(label(r.proxy), width)}  ${pad(r.ip ?? "?", 16)} ${pad(r.country ?? "", 4)} ${r.colo ?? ""}${mark}`,
        );
      } else {
        lines.push(`${c.red(pad(r.error, 8))}${lpad(r.ms, 6)}  ${pad(label(r.proxy), width)}  ${c.dim(r.message)}`);
      }
    }
    lines.push("");
  }

  const s = summary;
  const L = s.latency;
  lines.push(
    `${c.bold(`${s.working}/${s.checked} working`)} (${pct(s.working, s.checked)}%) in ${(s.elapsedMs / 1000).toFixed(1)}s`,
  );
  if (s.working) {
    lines.push(`  latency   p50 ${L.p50} ms · p90 ${L.p90} ms · fastest ${L.min} ms · slowest ${L.max} ms`);
    const shared = s.sharedExits ? c.yellow(` · ${s.sharedExits} sharing an exit IP`) : "";
    const statics = s.staticExits ? ` · ${s.staticExits} static` : "";
    lines.push(`  exits     ${s.uniqueExits} unique IPs${shared}${statics}${s.countries.length ? ` · ${s.countries.join(", ")}` : ""}`);
  }
  const fails = Object.entries(s.failures).sort((a, b) => b[1] - a[1]);
  if (fails.length) {
    lines.push(`  failures  ${fails.map(([code, n]) => `${n} ${c.red(code)}`).join(" · ")}`);
    for (const [code] of fails) lines.push(c.dim(`            ${pad(code, 12)} ${ERROR_HELP[code] ?? ""}`));
  }
  return lines.join("\n");
}

function safe(r) {
  // Credentials stay out of every report format; the raw line is only written by --out.
  const { proxy, ...rest } = r;
  return { proxy: label(proxy), protocol: proxy.protocol, ...rest };
}

export function json(results, summary) {
  return JSON.stringify({ summary, results: results.map(safe) }, null, 2);
}

export function csv(results) {
  const head = "proxy,protocol,ok,ms,exit_ip,country,colo,error";
  const rows = results.map((r) => {
    const s = safe(r);
    return [s.proxy, s.protocol, s.ok, s.ms, s.ip ?? "", s.country ?? "", s.colo ?? "", s.error ?? ""].join(",");
  });
  return [head, ...rows].join("\n");
}
