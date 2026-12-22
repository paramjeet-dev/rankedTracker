/**
 * Per-group battle lists for the trophy race and rivals, for the newest RACE_KEEP_SEASONS (8) exported seasons.
 * r/<season>-<ver>/<0..4095>.json.gz = { "<group>": { m:[tags], t:[minute deltas], a:[], d:[], s:[stars], p:[destruction], g:[attacker gain], x:{i: defender gain} } }
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { sql, log } from "@coc/core";
import { RACE_BUCKETS, bucket, packBattles } from "../../../apps/web/public/lib.js";
import { exportDir } from "./index.js";
import { staticDir, Spool, put, PASSES } from "./static.js";

export interface RaceSeason { id: number; ver: string }

export async function runRace(o: { force?: boolean } = {}): Promise<RaceSeason[]> {
  const root = staticDir(), keep = Number(process.env.RACE_KEEP_SEASONS ?? 8); fs.mkdirSync(root, { recursive: true });
  const core = new Database(path.join(exportDir(), "core.sqlite"), { readonly: true });
  const ids = (core.prepare("select season_id from seasons order by season_id desc limit ?").all(keep) as any[]).map((x) => Number(x.season_id)); core.close();
  let old: RaceSeason[] = []; try { old = JSON.parse(fs.readFileSync(path.join(root, "race.json"), "utf8")); } catch { /* first run */ }
  const out = old.filter((x) => ids.includes(x.id));
  const save = () => fs.writeFileSync(path.join(root, "race.json"), JSON.stringify(out));
  for (const id of ids.reverse()) {
    const date = new Date(id * 1000).toISOString().slice(0, 10), have = out.find((x) => x.id === id);
    if (!o.force && have && fs.existsSync(path.join(root, "r", `${id}-${have.ver}`, ".complete"))) { log("race", `${date}: up to date`); continue; }
    const [arch] = await sql<any[]>`select value from system_state where key = ${`archive:${id}`}`;
    if (arch?.value?.status === "dropped") { log("race", `${date}: skipped, battles are archived (npm run archive -- restore ${id})`); continue; }
    const tmp = path.join(root, ".tmp", `r${id}`), spool = new Spool(tmp, "r");
    let n = 0;
    const query = sql`select group_tag, attacker_tag, defender_tag, floor(extract(epoch from battle_time) - ${id})::int / 60 as min, stars, destruction, attacker_gain, defender_gain
      from battle where season_id = ${id}`;
    for await (const batch of query.cursor(50000)) {
      for (const x of batch as any[]) spool.add(bucket(x.group_tag, RACE_BUCKETS) >> 6, JSON.stringify([x.group_tag, Number(x.min), x.attacker_tag, x.defender_tag, x.stars, x.destruction, x.attacker_gain, x.defender_gain]));
      n += batch.length; if (n % 5000000 < 50000) log("race", `${date}: read ${n.toLocaleString()} battles`);
    }
    spool.close();
    if (!n) { spool.remove(); log("race", `${date}: no battles, skipped`); continue; }
    const ver = crypto.createHash("sha1").update(`1|${n}|${Date.now()}`).digest("hex").slice(0, 8), dir = path.join(root, "r", `${id}-${ver}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < PASSES; i++) {
      const groups = new Map<string, any[][]>();
      for (const l of spool.lines(i)) (groups.get(l[0]) ?? groups.set(l[0], []).get(l[0])!).push(l.slice(1));
      const files = new Map<number, Record<string, unknown>>();
      for (const [g, rows] of groups) { const b = bucket(g, RACE_BUCKETS); (files.get(b) ?? files.set(b, {}).get(b)!)[g] = packBattles(rows); }
      for (const [b, v] of files) put(path.join(dir, `${b}.json.gz`), v);
    }
    spool.remove(); fs.rmSync(tmp, { recursive: true, force: true }); fs.writeFileSync(path.join(dir, ".complete"), "");
    if (have) have.ver = ver; else out.push({ id, ver });
    save();
    const bytes = fs.readdirSync(dir).reduce((a, f) => a + fs.statSync(path.join(dir, f)).size, 0);
    log("race", `${date}: ${n.toLocaleString()} battles, ${(bytes / 2 ** 30).toFixed(2)} GB`);
  }
  save();
  return out;
}
