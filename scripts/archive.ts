/**
 * Parquet archive of ended seasons (see packages/archive/src/index.ts).
 *   npm run archive -- plan                         what is in Postgres, what is archived, what could be dropped
 *   npm run archive -- export <seasonId>|--eligible write + verify Parquet (Postgres untouched)
 *   npm run archive -- verify <seasonId>            compare the live partition with the file, group by group
 *   npm run archive -- drop <seasonId>|--eligible   DRY RUN: re-verify and report;  add --apply to detach + drop the partition (frees the disk)
 *   npm run archive -- restore <seasonId>           Parquet -> Postgres (needed before rebuilding a dropped season)
 * Needs ARCHIVE_DIR. Optional: ARCHIVE_TMP_DIR, ARCHIVE_KEEP_SEASONS (3), ARCHIVE_MEMORY_LIMIT (4GB), ARCHIVE_THREADS (4), ARCHIVE_ZSTD_LEVEL (6).
 */
import { sql, log } from "@coc/core";
import { archiveCfg, listCandidates, exportSeason, verifySeason, dropSeason, restoreSeason, iso } from "@coc/archive";

const argv = process.argv.slice(2), cmd = argv[0];
const flag = (f: string) => argv.includes(f);
const id = argv[1] && /^\d+$/.test(argv[1]) ? Number(argv[1]) : null;
const gb = (b: number) => +(b / 2 ** 30).toFixed(2);
let code = 0;
try {
  if (cmd === "plan") {
    const c = (() => { try { return archiveCfg(); } catch { return null; } })();
    const cands = await listCandidates(c);
    console.table(cands.map((x) => ({ season: iso(x.season), id: x.season, pg_GB: gb(x.pgBytes), rows_est: x.pgRows, agg: x.agg, layers: x.layers, archive: x.archive, droppable: x.eligible ? "yes" : "no", why: x.why })));
    const freeable = cands.filter((x) => x.eligible).reduce((a, x) => a + x.pgBytes, 0);
    log("archive", `partitions that could be dropped once exported: ${gb(freeable)} GB in Postgres (archive dir: ${c?.dir ?? "ARCHIVE_DIR not set"}, keep newest ${c?.keep ?? "?"} ended seasons)`);
  } else if (cmd === "export" && (id || flag("--eligible"))) {
    const c = archiveCfg();
    const list = id ? [id] : (await listCandidates(c)).filter((x) => x.eligible && x.archive !== "exported").map((x) => x.season);
    if (!list.length) log("archive", "nothing to export");
    for (const s of list) await exportSeason(s, c, { force: flag("--force") });
  } else if (cmd === "verify" && id) {
    const v = await verifySeason(id, archiveCfg(), { partitionRequired: false });
    log("archive", `${iso(id)}: ${v.mismatches.length ? "MISMATCH" : "OK"} | ${v.groups.toLocaleString()} groups, ${v.rows.toLocaleString()} battles${v.fileOnly ? " (file only: partition is gone; sha256 matches the manifest)" : ", Postgres == Parquet"}`);
    if (v.mismatches.length) { console.log(v.mismatches.slice(0, 10)); code = 1; }
  } else if (cmd === "drop" && (id || flag("--eligible"))) {
    const c = archiveCfg();
    const list = id ? [id] : (await listCandidates(c)).filter((x) => x.eligible && x.archive === "exported").map((x) => x.season);
    if (!list.length) log("archive", "nothing to drop (is it exported and verified? run `export --eligible` first)");
    for (const s of list) await dropSeason(s, c, { apply: flag("--apply"), force: flag("--force") });
  } else if (cmd === "restore" && id) {
    await restoreSeason(id, archiveCfg());
  } else { console.error("usage: npm run archive -- plan | export <id>|--eligible | verify <id> | drop <id>|--eligible [--apply] | restore <id>"); code = 1; }
} catch (e: any) { log("archive", "ERROR:", e?.message ?? e); code = 1; }
await sql.end(); process.exit(code);
