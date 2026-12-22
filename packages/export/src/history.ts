/**
 * History-only seasons: older than the first collected season, known only from player_season.
 * Writes p/<season>-h<ver>/<bucket>.json.gz plus history.json, which runStatic merges into manifest.json.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { sql, log } from "@coc/core";
import { BUCKETS, HIST, bucket } from "../../../apps/web/public/lib.js";
import { staticDir, Spool, put, PASSES } from "./static.js";

export interface HistorySeason { id: number; date: string; ver: string; players: number }

export async function runHistory(o: { force?: boolean } = {}): Promise<HistorySeason[]> {
  const root = staticDir(); fs.mkdirSync(root, { recursive: true });
  const [{ first }] = await sql<{ first: string | null }[]>`select min(season_id) as first from league_group
    where roster_fetched_at is not null and season_id in (select season_id from player_season_stats)`;
  if (!first) throw new Error("no aggregated season found: run the aggregator first");
  const ids = (await sql<{ season_id: string }[]>`select distinct season_id from player_season where season_id < ${first} order by 1`).map((x) => Number(x.season_id));
  let old: HistorySeason[] = []; try { old = JSON.parse(fs.readFileSync(path.join(root, "history.json"), "utf8")); } catch { /* first run */ }
  const out: HistorySeason[] = [];
  for (const id of ids) {
    const date = new Date(id * 1000).toISOString().slice(0, 10), have = old.find((x) => x.id === id);
    if (!o.force && have && fs.existsSync(path.join(root, "p", `${id}-${have.ver}`, ".complete"))) { out.push(have); log("history", `${date}: up to date`); continue; }
    const tmp = path.join(root, ".tmp", `h${id}`), spool = new Spool(tmp, "p"), hash = crypto.createHash("sha1").update(HIST.join(","));
    let players = 0;
    const query = sql`select player_tag, tier_id, placement, trophies, attack_wins, attack_losses, defense_wins, defense_losses, defense_stars
      from player_season where season_id = ${id} and tier_id between 105000026 and 105000033 order by player_tag`;
    for await (const batch of query.cursor(20000)) {
      for (const x of batch as any[]) {
        const line = JSON.stringify([x.player_tag, x.tier_id - 105000000, x.placement, x.trophies, x.attack_wins, x.attack_losses, x.defense_wins, x.defense_losses, x.defense_stars]);
        spool.add(bucket(x.player_tag, BUCKETS.p) >> 6, line); hash.update(line); players++;
      }
    }
    spool.close();
    const ver = "h" + hash.digest("hex").slice(0, 8), dir = path.join(root, "p", `${id}-${ver}`);
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < PASSES; i++) {
      const files = new Map<number, Record<string, unknown[]>>();
      for (const l of spool.lines(i)) { const b = bucket(l[0], BUCKETS.p); (files.get(b) ?? files.set(b, {}).get(b)!)[l[0]] = l.slice(1); }
      for (const [b, v] of files) put(path.join(dir, `${b}.json.gz`), v);
    }
    spool.remove(); fs.rmSync(tmp, { recursive: true, force: true }); fs.writeFileSync(path.join(dir, ".complete"), "");
    out.push({ id, date, ver, players });
    log("history", `${date}: ${players.toLocaleString()} players`);
  }
  fs.writeFileSync(path.join(root, "history.json"), JSON.stringify(out));
  return out;
}
