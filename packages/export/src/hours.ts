/** Attacks by UTC hour, for the newest HOURS_KEEP_SEASONS (8) exported seasons: h/<season>-<ver>/<bucket>.json.gz = { "<tag>": [24 counts] } */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { sql, log } from "@coc/core";
import { BUCKETS, bucket } from "../../../apps/web/public/lib.js";
import { exportDir } from "./index.js";
import { staticDir, Spool, put, PASSES } from "./static.js";

export interface HoursSeason { id: number; ver: string }

export async function runHours(o: { force?: boolean } = {}): Promise<HoursSeason[]> {
  const root = staticDir(), keep = Number(process.env.HOURS_KEEP_SEASONS ?? 8); fs.mkdirSync(root, { recursive: true });
  const core = new Database(path.join(exportDir(), "core.sqlite"), { readonly: true });
  const ids = (core.prepare("select season_id from seasons order by season_id desc limit ?").all(keep) as any[]).map((x) => Number(x.season_id)); core.close();
  let old: HoursSeason[] = []; try { old = JSON.parse(fs.readFileSync(path.join(root, "hours.json"), "utf8")); } catch { /* first run */ }
  const out = old.filter((x) => ids.includes(x.id));
  const save = () => fs.writeFileSync(path.join(root, "hours.json"), JSON.stringify(out));
  for (const id of ids.reverse()) {
    const date = new Date(id * 1000).toISOString().slice(0, 10), have = out.find((x) => x.id === id);
    if (!o.force && have && fs.existsSync(path.join(root, "h", `${id}-${have.ver}`, ".complete"))) { log("hours", `${date}: up to date`); continue; }
    const tmp = path.join(root, ".tmp", `a${id}`), spool = new Spool(tmp, "h"), hash = crypto.createHash("sha1").update("1");
    let players = 0;
    const query = sql`select player_tag, array_agg(hour order by hour) as hours, array_agg(n order by hour) as counts
      from player_hour_hist where season_id = ${id} group by player_tag order by player_tag`;
    for await (const batch of query.cursor(20000)) {
      for (const x of batch as any[]) {
        const h = new Array(24).fill(0); x.hours.forEach((hour: number, i: number) => (h[hour] = x.counts[i]));
        const line = JSON.stringify([x.player_tag, h]);
        spool.add(bucket(x.player_tag, BUCKETS.p) >> 6, line); hash.update(line); players++;
      }
    }
    spool.close();
    if (!players) { spool.remove(); log("hours", `${date}: no hourly data, skipped`); continue; }
    const ver = hash.digest("hex").slice(0, 8), dir = path.join(root, "h", `${id}-${ver}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < PASSES; i++) {
      const files = new Map<number, Record<string, unknown>>();
      for (const l of spool.lines(i)) { const b = bucket(l[0], BUCKETS.p); (files.get(b) ?? files.set(b, {}).get(b)!)[l[0]] = l[1]; }
      for (const [b, v] of files) put(path.join(dir, `${b}.json.gz`), v);
    }
    spool.remove(); fs.rmSync(tmp, { recursive: true, force: true }); fs.writeFileSync(path.join(dir, ".complete"), "");
    if (have) have.ver = ver; else out.push({ id, ver });
    save();
    const bytes = fs.readdirSync(dir).reduce((a, f) => a + fs.statSync(path.join(dir, f)).size, 0);
    log("hours", `${date}: ${players.toLocaleString()} players, ${(bytes / 2 ** 30).toFixed(2)} GB`);
  }
  save();
  return out;
}
