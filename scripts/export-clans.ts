/** Clan member lists. Then `npm run export:static -- --skip-names` and `npm run publish:r2`. */
import { log } from "@coc/core";
import { runClans } from "@coc/export";

let code = 0;
try { await runClans({ force: process.argv.includes("--force") }); }
catch (e: any) { log("clans", "ERROR:", e?.stack ?? e); code = 1; }
process.exit(code);
