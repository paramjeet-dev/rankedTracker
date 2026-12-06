/** Derive player_season rows for one ended season from its rosters (no API calls). Needed once for Oct 12/19/26 so the aggregator's 'prior' group strength has data.
 *  Only inserts/refreshes rows with source='derived'; an 'api' row is never overwritten. Usage: npm run derive-season -- 1792990800 */
import { sql, derivePlayerSeasons } from "@coc/core";
const s = Number(process.argv[2]);
if (!Number.isInteger(s) || s % 604800 !== 1791781200 % 604800) { console.error("usage: npm run derive-season -- <seasonId>  (a Monday 05:00 UTC unix start)"); process.exit(1); }
console.log("derived rows written:", await derivePlayerSeasons(s));
await sql.end();
