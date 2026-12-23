/**
 * SQLite export for the dashboard API (read-only data, rebuilt from the derived tables).
 *
 *   <EXPORT_DIR>/core.sqlite            small: seasons (+coverage labels), tiers, groups (+difficulty, cutoffs), rules, rank outcomes, tier summaries, expected-stars model
 *   <EXPORT_DIR>/names.sqlite           player_tag -> latest name / clan tag / last season seen (one row per player, not per season)
 *   <EXPORT_DIR>/season-<id>.sqlite     one shard per season: one compact row per member (integers only, scaled), percentiles inside the tier
 *
 * Shards are independent files: copy only the newest N to a small VPS, delete old ones, or serve them from elsewhere.
 * A shard is rebuilt only when the aggregator or layers finished that season again (or with force).
 * Scaled integers: avg_stars/exp_stars/def_conceded x100, rates and perf x1000, sos_z x100. pct_* are 0..100 percentiles inside (season, tier).
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { sql, log, envNum, seasonState, layersState } from "@coc/core";

export const EXPORT_VERSION = 1;
const T_MIN = 105000026, T_MAX = 105000033;
const iso = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
const r = (x: number | null | undefined, k: number) => (x === null || x === undefined || Number.isNaN(Number(x)) ? null : Math.round(Number(x) * k));
const gb = (b: number) => +(b / 2 ** 30).toFixed(3);

export const exportDir = () => process.env.EXPORT_DIR ?? path.join("data", "export");
const shardFile = (dir: string, s: number) => path.join(dir, `season-${s}.sqlite`);

function open(file: string, bulk = true) {
  fs.rmSync(file, { force: true });
  const db = new Database(file);
  if (bulk) { db.pragma("journal_mode = OFF"); db.pragma("synchronous = OFF"); db.pragma("locking_mode = EXCLUSIVE"); }
  return db;
}

export interface SeasonInfo { season: number; date: string; groups: number; rosteredGroups: number; members: number; finalLogs: number; battles: number; pctRostered: number; pctFinal: number; quality: string; aggDoneAt?: string; layersDoneAt?: string; rulesAllObserved: boolean | null; archived: boolean; ready: boolean; why: string }

export async function listSeasons(): Promise<SeasonInfo[]> {
  const rows = await sql<any[]>`
    select l.season_id, count(*)::int groups, count(l.roster_fetched_at)::int rostered,
           coalesce(sum(l.members_total), 0)::int members,
           (select count(*) from group_member gm where gm.season_id = l.season_id and gm.log_final)::int final_logs
    from league_group l where l.tier_id between ${T_MIN} and ${T_MAX} group by l.season_id order by l.season_id desc`;
  const out: SeasonInfo[] = [];
  for (const x of rows) {
    const s = Number(x.season_id), agg = await seasonState(s), lay = await layersState(s);
    const arch = (await sql`select value from system_state where key = ${`archive:${s}`}`)[0]?.value;
    const pctR = x.groups ? (100 * x.rostered) / x.groups : 0, pctF = x.members ? (100 * x.final_logs) / (x.members + 0.0001) : 0;
    const quality = pctR >= 99 && pctF >= 99 ? "full" : pctR >= 80 && pctF >= 80 ? "good" : pctR >= 20 && pctF >= 20 ? "partial" : "probe";
    let why = "";
    if (agg?.status !== "done") why = "aggregator not done"; else if (lay?.status !== "done") why = "layers not done"; else if (quality === "probe") why = "coverage too low (probe only)";
    out.push({ season: s, date: iso(s), groups: x.groups, rosteredGroups: x.rostered, members: x.members, finalLogs: x.final_logs, battles: Number(agg?.battlesTotal ?? 0), pctRostered: +pctR.toFixed(1), pctFinal: +pctF.toFixed(1), quality,
      aggDoneAt: agg?.doneAt, layersDoneAt: lay?.doneAt, rulesAllObserved: lay?.rulesAllObserved ?? null, archived: arch?.status === "dropped", ready: why === "", why });
  }
  return out;
}

function shardUpToDate(file: string, i: SeasonInfo): boolean {
  if (!fs.existsSync(file)) return false;
  try {
    const db = new Database(file, { readonly: true });
    const m = Object.fromEntries((db.prepare("select k, v from meta").all() as any[]).map((x) => [x.k, x.v]));
    db.close();
    return m.version === String(EXPORT_VERSION) && m.agg_done_at === i.aggDoneAt && m.layers_done_at === i.layersDoneAt && m.complete === "1";
  } catch { return false; }
}

// ------------------------------------------------------------------ shard
const SHARD_SQL = (s: number) => `
with m as (
  select gm.player_tag, gm.group_tag, lg.tier_id, gm.trophies, gm.player_name, gm.clan_tag,
         row_number() over (partition by gm.group_tag order by gm.trophies desc nulls last, coalesce(st.avg_stars, 0) desc, gm.player_tag)::int rk,
         st.attacks, st.avg_stars, st.three_star_rate, st.hundred_rate, st.near_miss_rate, st.expected_stars, st.perf_vs_expected, coalesce(st.log_complete, false) log_complete,
         pr.defenses, pr.hold_rate, pr.avg_stars_conceded, pr.def_vs_expected, pr.avg_opp_trophies, pr.sos_delta, pr.sos_z, coalesce(pr.def_log_complete, false) def_log_complete,
         coalesce(st.log_complete and st.attacks >= 10, false) qa, coalesce(pr.defenses >= 5 and pr.def_log_complete, false) qd
  from group_member gm
  join league_group lg on lg.season_id = gm.season_id and lg.group_tag = gm.group_tag
  left join player_season_stats st on st.season_id = gm.season_id and st.player_tag = gm.player_tag
  left join player_season_profile pr on pr.season_id = gm.season_id and pr.player_tag = gm.player_tag
  where gm.season_id = ${Number(s)} and lg.tier_id between ${T_MIN} and ${T_MAX})
select m.*,
  case when qa then round(100 * percent_rank() over (partition by tier_id, qa order by three_star_rate))::int end pct_three,
  case when qa then round(100 * percent_rank() over (partition by tier_id, qa order by avg_stars))::int end pct_stars,
  case when qa then round(100 * percent_rank() over (partition by tier_id, qa order by perf_vs_expected))::int end pct_perf,
  case when qd then round(100 * percent_rank() over (partition by tier_id, qd order by def_vs_expected desc))::int end pct_def,
  round(100 * percent_rank() over (partition by tier_id order by trophies))::int pct_trophies
from m`;

async function buildShard(dir: string, i: SeasonInfo) {
  const final = shardFile(dir, i.season), tmp = final + ".tmp", t0 = Date.now();
  const db = open(tmp), names = new Database(path.join(dir, "names.sqlite"));
  names.pragma("journal_mode = WAL"); names.pragma("synchronous = OFF");
  names.exec("create table if not exists names (tag text primary key, name text, clan_tag text, last_season integer) without rowid");
  const upName = names.prepare(`insert into names (tag, name, clan_tag, last_season) values (?, ?, ?, ?)
    on conflict (tag) do update set name = excluded.name, clan_tag = excluded.clan_tag, last_season = excluded.last_season where excluded.last_season >= names.last_season`);
  db.exec(`create table p (
      tag text primary key, grp text not null, tier integer not null, rank integer, trophies integer,
      attacks integer, avg_stars integer, three_star integer, hundred integer, near_miss integer, exp_stars integer, perf integer,
      defenses integer, def_hold integer, def_conceded integer, def_vs_exp integer,
      opp_trophies integer, sos_delta integer, sos_z integer,
      pct_three integer, pct_stars integer, pct_perf integer, pct_def integer, pct_trophies integer, flags integer) without rowid;
    create table meta (k text primary key, v text);
    create table tier_summary (tier integer primary key, players integer, qualified_attackers integer, avg_stars real, three_star real, perf real, qualified_defenders integer, def_hold real, def_conceded real);`);
  const ins = db.prepare(`insert into p values (${Array(25).fill("?").join(",")})`);
  const tiers = new Map<number, { n: number; qa: number; st: number; t3: number; pf: number; qd: number; hold: number; conc: number }>();
  let n = 0, buf: any[] = [], nbuf: any[] = [];
  const flush = db.transaction((rows: any[][]) => { for (const x of rows) ins.run(...x); });
  const flushNames = names.transaction((rows: any[][]) => { for (const x of rows) upName.run(...x); });
  await sql.begin(async (tx) => {
    await tx.unsafe("set local work_mem = '512MB'"); await tx.unsafe("set local statement_timeout = '60min'");
    for await (const batch of tx.unsafe(SHARD_SQL(i.season)).cursor(20000)) {
      for (const x of batch as any[]) {
        const tier = Number(x.tier_id) - 105000000, t = tiers.get(tier) ?? { n: 0, qa: 0, st: 0, t3: 0, pf: 0, qd: 0, hold: 0, conc: 0 };
        t.n++; if (x.qa) { t.qa++; t.st += x.avg_stars; t.t3 += x.three_star_rate; t.pf += x.perf_vs_expected ?? 0; } if (x.qd) { t.qd++; t.hold += x.hold_rate; t.conc += x.avg_stars_conceded; } tiers.set(tier, t);
        buf.push([x.player_tag, x.group_tag, tier, x.rk, x.trophies, x.attacks, r(x.avg_stars, 100), r(x.three_star_rate, 1000), r(x.hundred_rate, 1000), r(x.near_miss_rate, 1000), r(x.expected_stars, 100), r(x.perf_vs_expected, 1000),
          x.defenses, r(x.hold_rate, 1000), r(x.avg_stars_conceded, 100), r(x.def_vs_expected, 1000), r(x.avg_opp_trophies, 1), r(x.sos_delta, 1), r(x.sos_z, 100),
          x.pct_three, x.pct_stars, x.pct_perf, x.pct_def, x.pct_trophies, (x.log_complete ? 1 : 0) | (x.def_log_complete ? 2 : 0)]);
        nbuf.push([x.player_tag, x.player_name, x.clan_tag, i.season]); n++;
      }
      flush(buf); flushNames(nbuf); buf = []; nbuf = [];
      if (n % 400000 < 20000) log("export", `${i.date} shard: ${n.toLocaleString()} players`);
    }
  });
  db.exec("create index p_grp on p (grp, rank)");
  const ts = db.prepare("insert into tier_summary values (?,?,?,?,?,?,?,?,?)");
  for (const [tier, t] of [...tiers].sort((a, b) => a[0] - b[0])) ts.run(tier, t.n, t.qa, t.qa ? t.st / t.qa : null, t.qa ? t.t3 / t.qa : null, t.qa ? t.pf / t.qa : null, t.qd, t.qd ? t.hold / t.qd : null, t.qd ? t.conc / t.qd : null);
  const meta = db.prepare("insert into meta values (?, ?)");
  for (const [k, v] of Object.entries({ version: EXPORT_VERSION, season: i.season, date: i.date, players: n, agg_done_at: i.aggDoneAt ?? "", layers_done_at: i.layersDoneAt ?? "", built_at: new Date().toISOString(), complete: 1 })) meta.run(k, String(v));
  db.pragma("optimize"); db.close(); names.close();
  fs.renameSync(tmp, final);
  const bytes = fs.statSync(final).size;
  log("export", `${i.date} shard done: ${n.toLocaleString()} players, ${(bytes / 2 ** 20).toFixed(0)} MB (${(bytes / n).toFixed(0)} B/player), ${Math.round((Date.now() - t0) / 1000)}s`);
  return { players: n, bytes };
}

// ------------------------------------------------------------------ core
async function buildCore(dir: string, seasons: SeasonInfo[], shardsBuilt: Map<number, number>) {
  const final = path.join(dir, "core.sqlite"), tmp = final + ".tmp";
  const db = open(tmp);
  db.exec(`create table meta (k text primary key, v text);
    create table seasons (season_id integer primary key, date text, groups integer, rostered_groups integer, members integer, final_logs integer, battles integer, pct_rostered real, pct_final_logs real,
      quality text, rules_all_observed integer, archived integer, shard_players integer);
    create table tiers (tier integer primary key, tier_id integer, name text, config_promote_rate real, config_demote_rate real);
    create table groups (season_id integer, grp text, tier integer, n integer, avg_trophies real, stddev real, top10_share real, difficulty_z real, basis text, group_of_death integer,
      promote_n integer, demote_n integer, promote_line integer, promote_next integer, promote_gap integer, promote_tied integer, promote_bubble integer,
      demote_line integer, demote_prev integer, demote_gap integer, demote_tied integer, demote_bubble integer, primary key (season_id, grp)) without rowid;
    create table rules (season_id integer, tier integer, groups integer, promote_n integer, demote_n integer, promote_basis text, demote_basis text, known_share real, primary key (season_id, tier)) without rowid;
    create table rank_outcomes (tier integer, rank integer, n integer, promoted integer, stayed integer, demoted integer, primary key (tier, rank)) without rowid;
    create table tier_summary (season_id integer, tier integer, players integer, qualified_attackers integer, avg_stars real, three_star real, perf real, qualified_defenders integer, def_hold real, def_conceded real, primary key (season_id, tier)) without rowid;
    create table expected_stars (tier integer, diff_bucket integer, n integer, exp_stars real, exp_three real, primary key (tier, diff_bucket)) without rowid;`);
  const ids = seasons.map((x) => x.season), ins = (t: string, k: number) => db.prepare(`insert into ${t} values (${Array(k).fill("?").join(",")})`);
  const bulk = (stmt: any, rows: any[][]) => db.transaction(() => { for (const x of rows) stmt.run(...x); })();

  bulk(ins("seasons", 13), seasons.map((x) => [x.season, x.date, x.groups, x.rosteredGroups, x.members, x.finalLogs, x.battles, x.pctRostered, x.pctFinal, x.quality, x.rulesAllObserved === null ? null : x.rulesAllObserved ? 1 : 0, x.archived ? 1 : 0, shardsBuilt.get(x.season) ?? null]));
  bulk(ins("tiers", 5), (await sql<any[]>`select tier_id, name, promote_rate, demote_rate from league_tier where tier_id between ${T_MIN} and ${T_MAX} order by 1`).map((x) => [x.tier_id - 105000000, x.tier_id, x.name, x.promote_rate, x.demote_rate]));
  for await (const b of sql`select gs.season_id, gs.group_tag, gs.tier_id, gs.n, gs.avg_trophies, gs.stddev, gs.top10_share, gs.difficulty_z, gs.basis, gs.group_of_death,
      c.promote_n, c.demote_n, c.promote_line, c.promote_next, c.promote_gap, c.promote_tied, c.promote_bubble, c.demote_line, c.demote_prev, c.demote_gap, c.demote_tied, c.demote_bubble
    from group_stats gs left join group_cutoffs c on c.season_id = gs.season_id and c.group_tag = gs.group_tag where gs.season_id = any(${ids})`.cursor(20000)) {
    bulk(ins("groups", 22), (b as any[]).map((x) => [x.season_id, x.group_tag, x.tier_id - 105000000, x.n, r(x.avg_trophies, 10) === null ? null : r(x.avg_trophies, 10)! / 10, r(x.stddev, 10) === null ? null : r(x.stddev, 10)! / 10, r(x.top10_share, 1000) === null ? null : r(x.top10_share, 1000)! / 1000,
      r(x.difficulty_z, 100) === null ? null : r(x.difficulty_z, 100)! / 100, x.basis, x.group_of_death ? 1 : 0, x.promote_n, x.demote_n, x.promote_line, x.promote_next, x.promote_gap, x.promote_tied === null ? null : x.promote_tied ? 1 : 0, x.promote_bubble,
      x.demote_line, x.demote_prev, x.demote_gap, x.demote_tied === null ? null : x.demote_tied ? 1 : 0, x.demote_bubble]));
  }
  bulk(ins("rules", 8), (await sql<any[]>`select * from league_rules_empirical where season_id = any(${ids})`).map((x) => [x.season_id, x.tier_id - 105000000, x.groups, x.promote_n, x.demote_n, x.promote_basis, x.demote_basis, x.known_share]));
  bulk(ins("rank_outcomes", 6), (await sql<any[]>`select tier_id, rank, sum(n)::int n, sum(promoted)::int p, sum(stayed)::int s, sum(demoted)::int d from promotion_rank_stats where season_id = any(${ids}) group by 1, 2`).map((x) => [x.tier_id - 105000000, x.rank, x.n, x.p, x.s, x.d]));
  bulk(ins("expected_stars", 5), (await sql<any[]>`select tier_id, diff_bucket, n, exp_stars, exp_three from expected_stars_model`).map((x) => [x.tier_id === 99 ? 99 : x.tier_id - 105000000, x.diff_bucket, x.n, x.exp_stars, x.exp_three]));
  for (const x of seasons) {
    const f = shardFile(dir, x.season); if (!fs.existsSync(f)) continue;
    const sdb = new Database(f, { readonly: true });
    bulk(ins("tier_summary", 10), (sdb.prepare("select * from tier_summary").all() as any[]).map((t) => [x.season, t.tier, t.players, t.qualified_attackers, t.avg_stars, t.three_star, t.perf, t.qualified_defenders, t.def_hold, t.def_conceded]));
    sdb.close();
  }
  const meta = db.prepare("insert into meta values (?, ?)");
  for (const [k, v] of Object.entries({ version: EXPORT_VERSION, built_at: new Date().toISOString(), seasons: ids.join(","), note: "scaled integers are documented in packages/export/src/index.ts" })) meta.run(k, String(v));
  db.exec("analyze"); db.close(); fs.renameSync(tmp, final);
  return fs.statSync(final).size;
}

export async function runExport(o: { season?: number; force?: boolean; keepLast?: number }) {
  const dir = exportDir(); fs.mkdirSync(dir, { recursive: true });
  const all = await listSeasons();
  let todo = all.filter((x) => x.ready && (!o.season || x.season === o.season));
  for (const x of all.filter((y) => !y.ready && (!o.season || y.season === o.season))) log("export", `skip ${x.date}: ${x.why}`);
  const keep = o.keepLast ?? envNum("EXPORT_KEEP_SEASONS", 0);
  const exportable = all.filter((x) => x.ready); const wanted = keep ? exportable.slice(0, keep) : exportable;
  todo = todo.filter((x) => wanted.includes(x)).sort((a, b) => a.season - b.season); // oldest first: names.sqlite ends up with the newest name per player
  const players = new Map<number, number>();
  for (const x of wanted) { const f = shardFile(dir, x.season); if (fs.existsSync(f)) { const d = new Database(f, { readonly: true }); players.set(x.season, Number((d.prepare("select v from meta where k = 'players'").get() as any)?.v ?? 0)); d.close(); } }
  for (const x of todo) {
    if (!o.force && shardUpToDate(shardFile(dir, x.season), x)) { log("export", `skip ${x.date}: shard up to date`); continue; }
    if (x.archived) { log("export", `skip ${x.date}: raw battles archived (not needed here, but the derived tables are used; continuing)`); }
    const b = await buildShard(dir, x); players.set(x.season, b.players);
  }
  if (keep) for (const f of fs.readdirSync(dir).filter((f) => /^season-\d+\.sqlite$/.test(f))) { const id = Number(f.match(/\d+/)![0]); if (!wanted.some((x) => x.season === id)) { fs.rmSync(path.join(dir, f)); log("export", `removed old shard ${f} (EXPORT_KEEP_SEASONS=${keep})`); } }
  const coreBytes = await buildCore(dir, wanted, players);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sqlite")).map((f) => ({ file: f, MB: Math.round(fs.statSync(path.join(dir, f)).size / 2 ** 20) }));
  const total = files.reduce((a, f) => a + f.MB, 0);
  log("export", `core.sqlite ${(coreBytes / 2 ** 20).toFixed(0)} MB | total in ${dir}: ${(total / 1024).toFixed(2)} GB over ${files.length} files`);
  return { dir, files, totalGB: gb(total * 2 ** 20) };
}
export * from "./static.js";
export * from "./history.js";
export * from "./race.js";
export * from "./hours.js";
export * from "./clans.js";
