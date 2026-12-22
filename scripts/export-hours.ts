/** Hourly attack counts for the heatmap. Then `npm run export:static -- --skip-names` and `npm run publish:r2`. */
import { log } from "@coc/core";
import { runHours } from "@coc/export";

let code = 0;
try { await runHours({ force: process.argv.includes("--force") }); }
catch (e: any) { log("hours", "ERROR:", e?.stack ?? e); code = 1; }
process.exit(code);
