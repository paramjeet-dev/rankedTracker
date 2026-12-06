/**
 * Aggregator v2 (reads Postgres only, no API calls, writes only derived tables).
 *   npm run start:aggregator -- --plan            read-only report: what is ready, what would be built, disk, model
 *   npm run start:aggregator -- --once            build everything that is ready, then exit
 *   npm run start:aggregator                      same, then keep polling every AGG_POLL_MIN (default 15) minutes
 *   --season <id>   only that season     --rebuild   rebuild seasons already done     --fit-model   refit the frozen model now
 * Ctrl+C is safe at any time: the current chunk (seconds) finishes, progress is saved, the next run resumes.
 */
import { sql, sleep, log, envNum, aggOpts, acquireLock, inspectSeason, buildSeason, fitModel, seasonState, stopFlag, freeGb, iso, AGG_VERSION, purgeSeason } from "@coc/core";

process.env.PROC_NAME ??= "aggregator";
const argv = process.argv.slice(2);
const flag = (f: string) => argv.includes(f);
const only = argv.includes("--season") ? Number(argv[argv.indexOf("--season") + 1]) : null;
const opts = aggOpts();

let hits = 0;
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => {
  if (++hits > 1) { log("aggregator", "forced exit (a running chunk is rolled back by Postgres; no data is lost)"); process.exit(1); }
  stopFlag.stop = true; log("aggregator", "stop requested: finishing the current chunk (press Ctrl+C again to force)");
});

const seasonsToConsider = async () => (await sql<{ season_id: number }[]>`select distinct season_id from league_group order by 1`).map((r) => Number(r.season_id)).filter((s) => !only || s === only);

async function plan() {
  const free = await freeGb(opts.diskPath).catch(() => NaN);
  const model = await sql`select value from system_state where key = 'agg:model'`;
  log("aggregator", `PLAN (read-only) | timeline=${opts.timeline}${opts.timeline === "sample" ? ` ${opts.timelinePct}%` : ""} chunk=${opts.chunkGroups} groups | free disk on ${opts.diskPath}: ${free.toFixed(1)} GB (min ${opts.minFreeGb}) | model: ${model[0] ? "fitted " + model[0].value.fitAt : "NOT fitted (will be fitted on the first run)"}`);
  const rows = [];
  for (const s of await seasonsToConsider()) {
    const i = await inspectSeason(s, opts); const st = await seasonState(s);
    const action = !i.ready ? "wait" : st?.status === "done" && st.version === AGG_VERSION && !flag("--rebuild") ? (i.finalLogs > st.finalLogs * 1.005 ? "STALE -> rebuild" : "up to date") : st?.status === "building" ? "resume" : "build";
    rows.push({ season: iso(s), groups: i.groups, members: i.members, "% final logs": +(100 * i.coverage).toFixed(1), failed_jobs: i.failed, state: st?.status ?? "-", action, why: i.ready ? "" : i.reason });
  }
  console.table(rows);
}

async function pass(): Promise<number> {
  let built = 0;
  const infos = [];
  for (const s of await seasonsToConsider()) infos.push({ s, i: await inspectSeason(s, opts), st: await seasonState(s) });
  const model = await sql`select value from system_state where key = 'agg:model'`;
  if (flag("--fit-model") || !model[0]) {
    const usable = infos.filter((x) => x.i.ready && x.i.coverage >= opts.modelMinCoverage).slice(-4).map((x) => x.s);
    if (!usable.length) { log("aggregator", "no ready season with enough log coverage to fit the model yet"); return 0; }
    const r = await fitModel(usable, opts); log("aggregator", `model fitted: ${r.cells} cells from ${r.obs.toLocaleString()} battles (seasons ${usable.map(iso).join(", ")})`);
  }
  for (const { s, i, st } of infos) {
    if (stopFlag.stop) break;
    if (!i.ready) { log("aggregator", `skip ${iso(s)}: ${i.reason}`); continue; }
    const fresh = st?.status === "done" && st.version === AGG_VERSION && i.finalLogs <= st.finalLogs * 1.005;
    if (fresh && !flag("--rebuild")) { log("aggregator", `skip ${iso(s)}: up to date`); continue; }
    if (flag("--rebuild") && st) await purgeSeason(s); // clean slate: upserts alone would leave stale rows if raw data shrank
    const r = await buildSeason(s, opts, i);
    if (r === "done") { built++; log("aggregator", `DONE ${iso(s)}`); }
  }
  return built;
}

const release = await acquireLock();
if (!release) { log("aggregator", "another aggregator holds the lock (or an orphaned session does: check pg_stat_activity). Exiting without touching anything."); await sql.end(); process.exit(2); }
try {
  if (flag("--plan")) await plan();
  else {
    do {
      try { await pass(); } catch (e) { log("aggregator", "ERROR (progress is saved; next pass resumes)", e); if (flag("--once")) process.exitCode = 1; }
      if (flag("--once") || stopFlag.stop) break;
      for (let m = envNum("AGG_POLL_MIN", 15) * 60; m > 0 && !stopFlag.stop; m--) await sleep(1000);
    } while (!stopFlag.stop);
  }
} finally { await release(); await sql.end(); }
