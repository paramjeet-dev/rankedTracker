/** History-only seasons for the static site. Run once, then `npm run export:static -- --skip-names` and `npm run publish:r2`. */
import { log } from "@coc/core";
import { runHistory } from "@coc/export";

let code = 0;
try { await runHistory({ force: process.argv.includes("--force") }); }
catch (e: any) { log("history", "ERROR:", e?.stack ?? e); code = 1; }
process.exit(code);
