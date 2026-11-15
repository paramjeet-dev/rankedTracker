/** Re-queue member logs that have no final log and no queued job (e.g. after a job was dropped). Dry run by default.
 *   npm run requeue-logs                          dry run over every ended season the API still serves
 *   npm run requeue-logs -- --season 1791781200   one season
 *   npm run requeue-logs -- --apply
 *  Same dedupe key as the roster worker, so jobs that are already queued or running are never duplicated. */
import { sql, enqueueMany } from "@coc/core";
import { SEASON_LEN, currentSeasonId, oldestServedSeasonId } from "@coc/shared";

const apply = process.argv.includes("--apply"), si = process.argv.indexOf("--season");
const seasons: number[] = [];
if (si >= 0) seasons.push(Number(process.argv[si + 1])); else for (let s = oldestServedSeasonId(); s < currentSeasonId(); s += SEASON_LEN) seasons.push(s);
const day = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
const rows: any[] = [];
for (const s of seasons) {
  const [{ nonFinal }] = await sql<{ nonFinal: number }[]>`select count(*)::int as "nonFinal" from group_member where season_id = ${s} and not log_final`;
  const [{ queued }] = await sql<{ queued: number }[]>`select count(*)::int as queued from job where kind = 'memberlog' and status in ('queued', 'running') and payload->>'seasonId' = ${String(s)}`;
  let lastG = "", lastP = "", added = 0;
  if (apply) for (;;) {
    const page = await sql<{ group_tag: string; player_tag: string }[]>`select group_tag, player_tag from group_member where season_id = ${s} and not log_final and (group_tag, player_tag) > (${lastG}, ${lastP}) order by group_tag, player_tag limit 20000`;
    if (!page.length) break;
    await enqueueMany(page.map((r) => ({ kind: "memberlog", dedupeKey: `${s}:${r.group_tag}:${r.player_tag}`, payload: { seasonId: s, groupTag: r.group_tag, playerTag: r.player_tag }, priority: 3 })));
    added += page.length; ({ group_tag: lastG, player_tag: lastP } = page[page.length - 1]);
  }
  rows.push({ season: day(s), "members without final log": nonFinal, "jobs queued/running": queued, "likely missing": Math.max(nonFinal - queued, 0), ...(apply ? { "checked this run": added } : {}) });
}
console.table(rows); if (!apply) console.log("(dry run; add --apply)");
await sql.end();
