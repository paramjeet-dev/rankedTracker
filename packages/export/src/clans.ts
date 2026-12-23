/** Who from each clan played, for the newest CLANS_KEEP_SEASONS (4) exported seasons: c/<season>-<ver>/<bucket>.json.gz = { "<clan>": [name, [[tag, name, tier, trophies, group, attack_wins], ...]] } */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { sql, log } from "@coc/core";
import { BUCKETS, bucket } from "../../../apps/web/public/lib.js";
import { exportDir } from "./index.js";
import { staticDir, Spool, put, PASSES } from "./static.js";

export interface ClanSeason { id: number; date: string; ver: string }

export async function runClans(o: { force?: boolean } = {}): Promise<ClanSeason[]> {
  const root = staticDir(), keep = Number(process.env.CLANS_KEEP_SEASONS ?? 4); fs.mkdirSync(root, { recursive: true });
  const core = new Database(path.join(exportDir(), "core.sqlite"), { readonly: true });
  const ids = (core.prepare("select season_id from seasons order by season_id desc limit ?").all(keep) as any[]).map((x) => Number(x.season_id)); core.close();
  let old: ClanSeason[] = []; try { old = JSON.parse(fs.readFileSync(path.join(root, "clans.json"), "utf8")); } catch { /* first run */ }
  const out = old.filter((x) => ids.includes(x.id));
  const save = () => fs.writeFileSync(path.join(root, "clans.json"), JSON.stringify(out.sort((a, b) => a.id - b.id)));
  for (const id of [...ids].reverse()) {
    const date = new Date(id * 1000).toISOString().slice(0, 10), have = out.find((x) => x.id === id);
    if (!o.force && have && fs.existsSync(path.join(root, "c", `${id}-${have.ver}`, ".complete"))) { log("clans", `${date}: up to date`); continue; }
    const tmp = path.join(root, ".tmp", `c${id}`), spool = new Spool(tmp, "c"), hash = crypto.createHash("sha1").update("1");
    let players = 0;
    const query = sql`select gm.clan_tag, gm.clan_name, gm.player_tag, gm.player_name, lg.tier_id, gm.trophies, gm.group_tag, gm.attack_wins
      from group_member gm join league_group lg using (season_id, group_tag)
      where gm.season_id = ${id} and gm.clan_tag is not null and gm.clan_tag <> '' order by gm.clan_tag, gm.player_tag`;
    for await (const batch of query.cursor(20000)) {
      for (const x of batch as any[]) {
        const line = JSON.stringify([x.clan_tag, x.clan_name, x.player_tag, x.player_name, x.tier_id - 105000000, x.trophies, x.group_tag, x.attack_wins]);
        spool.add(bucket(x.clan_tag, BUCKETS.p) >> 6, line); hash.update(line); players++;
      }
    }
    spool.close();
    if (!players) { spool.remove(); log("clans", `${date}: no clan data, skipped`); continue; }
    const ver = hash.digest("hex").slice(0, 8), dir = path.join(root, "c", `${id}-${ver}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < PASSES; i++) {
      const files = new Map<number, Record<string, [string, unknown[][]]>>();
      for (const [clan, clanName, ...member] of spool.lines(i)) {
        const b = bucket(clan, BUCKETS.p), f = files.get(b) ?? files.set(b, {}).get(b)!;
        (f[clan] ??= [clanName, []])[1].push(member);
      }
      for (const [b, v] of files) put(path.join(dir, `${b}.json.gz`), v);
    }
    spool.remove(); fs.rmSync(tmp, { recursive: true, force: true }); fs.writeFileSync(path.join(dir, ".complete"), "");
    if (have) have.ver = ver; else out.push({ id, date, ver });
    save();
    const bytes = fs.readdirSync(dir).reduce((a, f) => a + fs.statSync(path.join(dir, f)).size, 0);
    log("clans", `${date}: ${players.toLocaleString()} players, ${(bytes / 2 ** 30).toFixed(2)} GB`);
  }
  save();
  return out;
}
