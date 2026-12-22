/** Battle lists for the trophy race. Then `npm run export:static -- --skip-names` and `npm run publish:r2`. */
import { sql, log } from "@coc/core";
import { runRace } from "@coc/export";

let code = 0;
try { await runRace({ force: process.argv.includes("--force") }); }
catch (e: any) { log("race", "ERROR:", e?.stack ?? e); code = 1; }
process.exit(code);
