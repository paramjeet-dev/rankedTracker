/**
 * SQLite export for the dashboard (see packages/export/src/index.ts).
 *   npm run export:sqlite -- --plan                 which seasons are exportable / have a shard
 *   npm run export:sqlite                           build missing or stale shards, then core.sqlite
 *   npm run export:sqlite -- --season <id> [--force] [--keep-last N]
 * Env: EXPORT_DIR (default data/export), EXPORT_KEEP_SEASONS (0 = all). Reads Postgres only. Run after aggregator + layers.
 */
import fs from "node:fs";
import path from "node:path";
import { sql, log } from "@coc/core";
import { listSeasons, runExport, exportDir } from "@coc/export";

const argv = process.argv.slice(2), flag = (f: string) => argv.includes(f), val = (f: string) => (flag(f) ? Number(argv[argv.indexOf(f) + 1]) : undefined);
let code = 0;
try {
  if (flag("--plan")) {
    const dir = exportDir();
    console.table((await listSeasons()).map((x) => ({ season: x.date, id: x.season, quality: x.quality, rostered_pct: x.pctRostered, final_logs_pct: x.pctFinal, ready: x.ready ? "yes" : "no", why: x.why,
      shard_MB: fs.existsSync(path.join(dir, `season-${x.season}.sqlite`)) ? Math.round(fs.statSync(path.join(dir, `season-${x.season}.sqlite`)).size / 2 ** 20) : "-" })));
  } else await runExport({ season: val("--season"), force: flag("--force"), keepLast: val("--keep-last") });
} catch (e: any) { log("export", "ERROR:", e?.stack ?? e); code = 1; }
await sql.end(); process.exit(code);
