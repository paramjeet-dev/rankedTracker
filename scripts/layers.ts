/**
 * Derived layers (defense profile, strength of schedule, promotion rules, group cutoffs). Reads Postgres only, writes only derived tables.
 *   npm run layers -- --plan                 read-only: which seasons are ready / stale
 *   npm run layers -- --once [--season <id>] [--rebuild]
 * Run it after `npm run start:aggregator -- --once` has finished the season. Shares the aggregator's lock, so the two never run together.
 */
import { sql, log, aggOpts, acquireLock, inspectLayers, layersAction, layersState, buildLayers, refreshRules, seasonState, stopFlag, iso, purgeLayers } from "@coc/core";

process.env.PROC_NAME ??= "layers";
const argv = process.argv.slice(2), flag = (f: string) => argv.includes(f);
const only = flag("--season") ? Number(argv[argv.indexOf("--season") + 1]) : null;
const opts = aggOpts();
let hits = 0;
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => {
  if (++hits > 1) { log("layers", "forced exit (a running chunk is rolled back by Postgres)"); process.exit(1); }
  stopFlag.stop = true; log("layers", "stop requested: finishing the current chunk (Ctrl+C again to force)");
});
const seasons = async () => (await sql<{ season_id: number }[]>`select distinct season_id from league_group order by 1`).map((r) => Number(r.season_id)).filter((s) => !only || s === only);

const release = await acquireLock();
if (!release) { log("layers", "the aggregator (or another layers run) holds the lock. Exiting."); await sql.end(); process.exit(2); }
try {
  if (!flag("--plan") && !flag("--once")) { console.error("usage: npm run layers -- --plan | --once [--season <id>] [--rebuild]"); process.exitCode = 1; }
  else {
    const rows = [];
    for (const s of await seasons()) {
      const i = await inspectLayers(s), st = await layersState(s), agg = await seasonState(s);
      const action = layersAction(i, st, agg, flag("--rebuild"));
      if (flag("--plan")) { rows.push({ season: iso(s), state: st?.status ?? "-", action, why: i.ready ? "" : i.reason, next_rows: i.nextRows, rules_all_observed: st?.rulesAllObserved ?? "" }); continue; }
      if (stopFlag.stop || !i.ready) { if (!i.ready) log("layers", `skip ${iso(s)}: ${i.reason}`); continue; }
      if (action === "up to date") { log("layers", `skip ${iso(s)}: up to date`); continue; }
      if (action === "wait") continue;
      if (action.startsWith("rules refresh") && !flag("--rebuild")) { if ((await refreshRules(s, opts)) === "done") log("layers", `RULES REFRESHED ${iso(s)}`); continue; }
      if (flag("--rebuild") && st) await purgeLayers(s);
      if (action.startsWith("STALE") && st) await purgeLayers(s);
      const r = await buildLayers(s, opts, i); if (r === "done") log("layers", `DONE ${iso(s)}`);
    }
    if (flag("--plan")) console.table(rows);
  }
} catch (e) { log("layers", "ERROR (progress is saved; the next run resumes)", e); process.exitCode = 1; }
finally { await release(); await sql.end(); }
