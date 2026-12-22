/**
 * Static site data for Cloudflare R2 (see packages/export/src/static.ts and docs/static.md).
 *   npm run export:static [-- --season <id>] [--force] [--skip-names]   (--skip-names keeps the previous names/search files: saves ~4 min and the weekly re-upload of all name files)
 * Env: NAMES_LEAF_CAP (default 4000 names per search file).
 * Reads the SQLite export (run `npm run export:sqlite` first). Env: EXPORT_DIR (input), STATIC_DIR (output, default data/static).
 */
import { log } from "@coc/core";
import { runStatic } from "@coc/export";

const argv = process.argv.slice(2), flag = (f: string) => argv.includes(f);
let code = 0;
try { await runStatic({ season: flag("--season") ? Number(argv[argv.indexOf("--season") + 1]) : undefined, force: flag("--force"), skipNames: flag("--skip-names") }); }
catch (e: any) { log("static", "ERROR:", e?.stack ?? e); code = 1; }
process.exit(code);
