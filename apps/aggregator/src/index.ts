
/** Aggregator: rebuilds derived tables for recent seasons whenever new battles landed. Reads Postgres only (no API calls). */
import { sql, sleep, log, rebuildSeason, refitExpectedStars, scoreSeason } from "@coc/core";

process.env.PROC_NAME ??= "aggregator";

const seen = new Map<number, number>(); // season -> battle count at last build

const POLL_INTERVAL = 15 * 60_000;
const HEARTBEAT_INTERVAL = 5 * 60_000;

let lastHeartbeat = Date.now();
let lastSuccessfulCheck = 0;
let totalRebuilds = 0;

for (;;) {
  try {
    const rows = await sql<{ season_id: number; n: number }[]>`
      select season_id, count(*)::int n
      from battle
      group by 1
      order by 1 desc
      limit 4
    `;

    lastSuccessfulCheck = Date.now();

    const dirty = rows.filter(
      (r) => seen.get(Number(r.season_id)) !== r.n
    );

    if (dirty.length) {
      log("aggregator", `detected ${dirty.length} season(s) requiring rebuild`);

      await refitExpectedStars();

      for (const r of dirty) {
        const seasonId = Number(r.season_id);

        log("aggregator", `rebuilding season ${seasonId}...`);

        await rebuildSeason(seasonId);
        await scoreSeason(seasonId);

        seen.set(seasonId, r.n);
        totalRebuilds++;

        log(
          "aggregator",
          `successfully rebuilt season ${seasonId} (${r.n} battles)`
        );
      }
    } else {
      log("aggregator", `healthy: checked ${rows.length} seasons, no rebuild needed`);
    }

  } catch (e) {
    log("aggregator", "error", e);
  }

  // Periodic heartbeat
  if (Date.now() - lastHeartbeat >= HEARTBEAT_INTERVAL) {
    log(
      "aggregator",
      `heartbeat: running normally | tracked seasons: ${seen.size} | total rebuilds: ${totalRebuilds} | last successful check: ${
        lastSuccessfulCheck
          ? new Date(lastSuccessfulCheck).toISOString()
          : "none"
      }`
    );

    lastHeartbeat = Date.now();
  }

  await sleep(POLL_INTERVAL);
}
