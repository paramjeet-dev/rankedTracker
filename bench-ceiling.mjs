// Run ON THE VPS against a TEST gateway (its own port) - never against the production gateway.
//   node bench-ceiling.mjs <SECRET> <bench-paths.json> [gateway url = http://127.0.0.1:8788] [seconds per step = 20] [levels = 1,2,3,4,6,8]
// Each level runs <level> parallel loops that send /v1batch requests of 50 paths back to back (roughly 100-150 calls/s per loop on a fast path),
// then reports: attempted/served calls per second, throttled (429) calls and errors (5xx, 403 ...), batch latency, the deepest gateway queue seen (/_stats),
// the VPS's total CPU busy %, and this script's own CPU % (of one core). It stops at the first level that sees a 429, so the previous level is the highest clean rate.
// Run it while your workers are stopped (the keys are shared with production) and keep it short: nobody has published what Supercell does about repeated 429s.
import http from "node:http"; import fs from "node:fs"; import os from "node:os";
const [secret, pathsFile, base = "http://127.0.0.1:8788", secs = "20", lv = "1,2,3,4,6,8"] = process.argv.slice(2);
if (!secret || !pathsFile) { console.log("usage: node bench-ceiling.mjs <SECRET> <bench-paths.json> [url] [seconds] [levels]"); process.exit(1); }
if (/:8787\b/.test(base)) { console.log("refusing to run against port 8787 (production). Start a test gateway on another port."); process.exit(1); }
const paths = JSON.parse(fs.readFileSync(pathsFile, "utf8")), seconds = Number(secs), levels = lv.split(",").map(Number);
if (paths.length < 5000) console.log(`warning: only ${paths.length} distinct paths; repeats may be served from a cache and inflate the result. Export 20000+ (BENCH_COUNT).`);
const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });
const req = (method, path, body) => new Promise((resolve, reject) => {
  const h = { "x-gateway-secret": secret }; if (body) { h["content-type"] = "application/json"; h["content-length"] = Buffer.byteLength(body); }
  const r = http.request(new URL(path, base), { method, agent, timeout: 120000, headers: h }, (res) => {
    const chunks = []; res.on("data", (c) => chunks.push(c)); res.on("end", () => { try { resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); } catch { resolve({ status: res.statusCode, json: null }); } });
  });
  r.on("error", reject); r.on("timeout", () => r.destroy(new Error("timeout"))); r.end(body);
});
const stats = async () => { try { return (await req("GET", "/_stats")).json; } catch { return null; } };
const cpuNow = () => os.cpus().reduce((a, c) => { for (const k of Object.keys(c.times)) a.total += c.times[k]; a.idle += c.times.idle; return a; }, { total: 0, idle: 0 });
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0; };
const s0 = await stats(); if (!s0) { console.log(`cannot read ${base}/_stats - is the test gateway running and is the secret right?`); process.exit(1); }
console.log(`test gateway ${base}: ${s0.keys?.length ?? "?"} keys; VPS has ${os.cpus().length} CPU(s)`);
const rows = []; let n = 0, ceiling = null, hit429 = false;
for (const c of levels) {
  let served = 0, throttled = 0, serverErr = 0, failedBatches = 0, maxQueue = 0; const ms = [];
  const end = Date.now() + seconds * 1000, wall0 = Date.now(), c0 = cpuNow(), p0 = process.cpuUsage();
  const sampler = setInterval(async () => { const s = await stats(); if (s && typeof s.queue === "number") maxQueue = Math.max(maxQueue, s.queue); }, 1000);
  await Promise.all(Array.from({ length: c }, async () => {
    while (Date.now() < end) {
      const i = n++, t0 = Date.now();
      try {
        const r = await req("POST", "/v1batch", JSON.stringify({ paths: Array.from({ length: 50 }, (_, k) => paths[(i * 50 + k) % paths.length]) }));
        if (!r.json) { failedBatches++; continue; }
        ms.push(Date.now() - t0);
        // served = 200 or 404; 403 (key/IP rejected) and 5xx count as errors, never as served
        for (const x of r.json.results) { if (x.status === 429) throttled++; else if (x.status === 200 || x.status === 404) served++; else serverErr++; }
      } catch { failedBatches++; }
    }
  }));
  clearInterval(sampler);
  const wall = (Date.now() - wall0) / 1000, c1 = cpuNow(), p1 = process.cpuUsage();
  rows.push({ parallel_batches: c, attempted_per_s: +((served + throttled + serverErr) / wall).toFixed(1), served_per_s: +(served / wall).toFixed(1), throttled_429: throttled, errors_non200: serverErr, failed_batches: failedBatches,
    p50_batch_ms: pct(ms, 0.5), p95_batch_ms: pct(ms, 0.95), max_gw_queue: maxQueue, vps_cpu_pct: Math.round(100 * (1 - (c1.idle - c0.idle) / (c1.total - c0.total))), bench_cpu_pct: Math.round(100 * ((p1.user - p0.user) + (p1.system - p0.system)) / 1e6 / wall) });
  console.table(rows.slice(-1));
  if (throttled > 0) { hit429 = true; ceiling = rows.length > 1 ? rows[rows.length - 2].served_per_s : null; console.log(`429s at ${c} parallel batches (~${rows[rows.length - 1].served_per_s}/s served). Stopping. Highest clean level: ${ceiling ?? "none (the first level already throttled)"} calls/s`); break; }
  await new Promise((r) => setTimeout(r, 6000)); // let any key cooldown pass
}
const best = Math.max(...rows.map((r) => r.served_per_s)), last = rows[rows.length - 1];
if (!hit429) console.log(`No 429 up to ${best} calls/s served. ${last.vps_cpu_pct >= 90 ? "The VPS CPU was at " + last.vps_cpu_pct + "% - the VPS is the limit, not Supercell. " : ""}${last.max_gw_queue > 200 ? "The gateway queue was deep (" + last.max_gw_queue + "): the test gateway's own pacing (RPS_PER_KEY x keys) is the cap - raise RPS_PER_KEY or add levels. " : ""}If served_per_s stopped growing with a shallow queue and low CPU, add more parallel levels.`);
console.log("\nSUMMARY"); console.table(rows); process.exit(0);
