/**
 * Aggregator v2. Reads layers A/B/C, writes ONLY derived tables (trophy_timeline, player_season_stats, player_hour_hist, group_stats,
 * expected_stars_model) and its own system_state keys ('agg:*'). Never touches player_season/group_member/league_group/battle/job.
 *
 * Safety properties:
 *  - a season is built only when it is ready (ended + grace, no queued roster/memberlog jobs, no recent API calls for it)
 *  - work is chunked by group (every battle, member and stat belongs to exactly one group); each chunk is ONE short transaction that also
 *    advances the resume cursor, so Ctrl+C / crash / power loss at any point leaves valid, resumable state and no long transaction
 *    (a multi-hour transaction would stop autovacuum cleaning the job table)
 *  - all writes are upserts: re-running a chunk or season is harmless
 *  - single instance (advisory lock), disk-space guard, statement timeout per chunk, throttle between chunks
 *  - the expected-stars model is fitted once (sampled) and frozen, so scores are comparable across seasons and never empty mid-run
 */
import { statfs } from "node:fs/promises";
import { sql } from "./db.js";
import { envNum, log } from "./config.js";

export const AGG_VERSION = 1; // bump when the logic changes: done seasons then rebuild
const WEEK = 604800;
const T_MIN = 105000026, T_MAX = 105000033;
const BUCKET = 12; // diff buckets clamp to [-12, 12] (50 trophies each); bucket 99 = tier mean fallback
export type TimelineMode = "sample" | "all" | "off";

export interface AggOpts {
  timeline: TimelineMode; timelinePct: number; chunkGroups: number; throttleMs: number;
  minFreeGb: number; diskPath: string; graceH: number; workMem: string; modelPct: number; modelMinCoverage: number;
}
export function aggOpts(): AggOpts {
  const tl = (process.env.AGG_TIMELINE ?? "sample") as TimelineMode;
  if (!["sample", "all", "off"].includes(tl)) throw new Error(`AGG_TIMELINE must be sample|all|off, got ${tl}`);
  const workMem = process.env.AGG_WORK_MEM ?? "128MB";
  if (!/^\d+(kB|MB|GB)$/.test(workMem)) throw new Error(`AGG_WORK_MEM must look like 128MB, got ${workMem}`);
  return {
    timeline: tl, timelinePct: envNum("AGG_TIMELINE_PCT", 2), chunkGroups: envNum("AGG_CHUNK_GROUPS", 3000), throttleMs: envNum("AGG_THROTTLE_MS", 250),
    minFreeGb: envNum("AGG_MIN_FREE_GB", 30), diskPath: process.env.AGG_DISK_PATH ?? ".", graceH: envNum("AGG_GRACE_H", 74),
    workMem, modelPct: envNum("AGG_MODEL_PCT", 10), modelMinCoverage: envNum("AGG_MODEL_MIN_COVERAGE", 0.9),
  };
}

const getState = async (k: string) => (await sql`select value from system_state where key = ${k}`)[0]?.value as any;
const setStateOn = (db: any, k: string, v: unknown) => db`insert into system_state (key, value, updated_at) values (${k}, ${db.json(v as any)}, now())
  on conflict (key) do update set value = excluded.value, updated_at = now()`;
const setState = (k: string, v: unknown) => setStateOn(sql, k, v);
export const seasonState = (s: number) => getState(`agg:${s}`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Remove every derived row of one season (used by --rebuild after raw data changed, e.g. duplicate battles were merged). Never touches layers A/B/C. */
export async function purgeSeason(s: number) {
  for (const t of ["trophy_timeline", "player_season_stats", "player_hour_hist", "group_stats"]) {
    const r = await sql.unsafe(`delete from ${t} where season_id = ${Number(s)}`);
    log("aggregator", `purged ${t} for ${iso(s)}: ${r.count.toLocaleString()} rows`);
  }
  await sql`delete from system_state where key = ${`agg:${s}`}`;
}
export const stopFlag = { stop: false };
export const iso = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);

/** One aggregator at a time. Holds a session advisory lock on a dedicated connection until release(). */
export async function acquireLock(): Promise<(() => Promise<void>) | null> {
  const conn = await sql.reserve();
  const [{ ok }] = await conn`select pg_try_advisory_lock(727001) as ok`;
  if (!ok) { conn.release(); return null; }
  return async () => { await conn`select pg_advisory_unlock(727001)`; conn.release(); };
}

export async function freeGb(path: string): Promise<number> { const s = await statfs(path); return (Number(s.bavail) * Number(s.bsize)) / 2 ** 30; }

export interface Ready { season: number; ready: boolean; reason: string; members: number; finalLogs: number; coverage: number; groups: number; battles: number; failed: number; }

/** Cheap counts (index-only where possible). Reads only. */
export async function inspectSeason(s: number, opts: AggOpts, now = Date.now()): Promise<Ready> {
  const [m] = await sql<{ members: number; fin: number }[]>`select count(*)::int members, count(*) filter (where log_final)::int fin from group_member where season_id = ${s}`;
  const [g] = await sql<{ n: number }[]>`select count(*)::int n from league_group where season_id = ${s} and tier_id between ${T_MIN} and ${T_MAX}`;
  const [b] = await sql<{ n: number }[]>`select coalesce((select reltuples::bigint from pg_class where relname = ${"battle_" + s}), 0) n`;
  const base = { season: s, members: m.members, finalLogs: m.fin, coverage: m.members ? m.fin / m.members : 0, groups: g.n, battles: Number(b.n), failed: 0 };
  const arch = await getState(`archive:${s}`);
  if (arch?.status === "dropped") return { ...base, ready: false, reason: "raw battles are archived to Parquet and dropped from Postgres: restore them first (npm run archive -- restore <id>)" };
  const endsAt = s + WEEK;
  if (now / 1000 < endsAt + opts.graceH * 3600)
    return { ...base, ready: false, reason: `not ready until ${new Date((endsAt + opts.graceH * 3600) * 1000).toISOString().slice(0, 16)}Z (season end + ${opts.graceH}h: the +72h roster sweep must finish)` };
  const [q] = await sql<{ n: number }[]>`select count(*)::int n from job where kind in ('roster', 'memberlog') and status = 'queued' and season_id = ${s}`;
  if (q.n > 0) return { ...base, ready: false, reason: `${q.n.toLocaleString()} roster/memberlog jobs still queued` };
  const [r] = await sql<{ n: number }[]>`select count(*)::int n from fetch_log where at > now() - interval '5 minutes' and season_id = ${s}`;
  if (r.n > 0) return { ...base, ready: false, reason: `${r.n} API calls for this season in the last 5 min (jobs still running)` };
  if (m.members === 0) return { ...base, ready: false, reason: "no members stored" };
  const [f] = await sql<{ n: number }[]>`select count(*)::int n from job where kind in ('roster', 'memberlog') and status = 'failed' and season_id = ${s}`;
  return { ...base, failed: f.n, ready: true, reason: "ready" };
}

/** Fit the expected-stars lookup from a sample of groups of the given seasons, then swap it in with one short transaction. */
export async function fitModel(seasons: number[], opts: AggOpts): Promise<{ cells: number; obs: number }> {
  const acc = new Map<string, { tier: number; bkt: number; n: number; s: number; s3: number }>();
  let obs = 0;
  for (const s of seasons) {
    const tags = (await sql<{ group_tag: string }[]>`select group_tag from league_group where season_id = ${s} and tier_id between ${T_MIN} and ${T_MAX}
      and (hashtext(group_tag) & 2147483647) % 100 < ${opts.modelPct} order by group_tag`).map((r) => r.group_tag);
    log("aggregator", `model fit: season ${iso(s)} sample ${tags.length} groups (${opts.modelPct}%)`);
    for (let i = 0; i < tags.length; i += 500) {
      if (stopFlag.stop) throw new Error("stopped during model fit");
      const part = tags.slice(i, i + 500);
      const rows = await sql<{ tier: number; bkt: number; n: number; s: number; s3: number }[]>`
        select lg.tier_id tier, greatest(${-BUCKET}, least(${BUCKET}, floor((ga.trophies - gd.trophies) / 50.0)))::int bkt,
               count(*)::int n, sum(b.stars)::int s, sum((b.stars = 3)::int)::int s3
        from battle b
        join group_member ga on ga.season_id = b.season_id and ga.group_tag = b.group_tag and ga.player_tag = b.attacker_tag
        join group_member gd on gd.season_id = b.season_id and gd.group_tag = b.group_tag and gd.player_tag = b.defender_tag
        join league_group lg on lg.season_id = b.season_id and lg.group_tag = b.group_tag
        where b.season_id = ${s} and b.group_tag = any(${part}) and lg.tier_id between ${T_MIN} and ${T_MAX} and ga.trophies is not null and gd.trophies is not null
        group by 1, 2`;
      for (const r of rows) {
        const k = `${r.tier}:${r.bkt}`; const a = acc.get(k) ?? { tier: r.tier, bkt: r.bkt, n: 0, s: 0, s3: 0 };
        a.n += r.n; a.s += r.s; a.s3 += r.s3; acc.set(k, a); obs += r.n;
      }
    }
  }
  if (obs < 10_000) throw new Error(`model fit has only ${obs} observations; refusing to replace the model`);
  const tier = new Map<number, { n: number; s: number; s3: number }>();
  for (const a of acc.values()) { const t = tier.get(a.tier) ?? { n: 0, s: 0, s3: 0 }; t.n += a.n; t.s += a.s; t.s3 += a.s3; tier.set(a.tier, t); }
  const missing = [...Array(T_MAX - T_MIN + 1).keys()].map((i) => T_MIN + i).filter((id) => !tier.has(id));
  if (missing.length) throw new Error(`model fit has no observations for tier(s) ${missing.join(", ")}; refusing to replace the model (raise AGG_MODEL_PCT)`);
  const K = 20;
  const rows: any[] = [];
  for (const a of acc.values()) { const t = tier.get(a.tier)!; const m = t.s / t.n, m3 = t.s3 / t.n;
    rows.push({ tier_id: a.tier, diff_bucket: a.bkt, n: a.n, exp_stars: (a.s + K * m) / (a.n + K), exp_three: (a.s3 + K * m3) / (a.n + K) }); }
  for (const [tid, t] of tier) rows.push({ tier_id: tid, diff_bucket: 99, n: t.n, exp_stars: t.s / t.n, exp_three: t.s3 / t.n });
  await sql.begin(async (tx) => {
    await tx`delete from expected_stars_model`;
    await tx`insert into expected_stars_model ${(tx as any)(rows, "tier_id", "diff_bucket", "n", "exp_stars", "exp_three")}`;
    await setStateOn(tx, "agg:model", { seasons, pct: opts.modelPct, obs, cells: rows.length, fitAt: new Date().toISOString(), version: AGG_VERSION });
  });
  return { cells: rows.length, obs };
}

const tlFilter = (o: AggOpts) => o.timeline === "all" ? "true" : `(hashtext(group_tag) & 2147483647) % 100 < ${Math.floor(o.timelinePct)}`;

/** Build (or resume) one season. Returns 'done' or 'stopped'. Throws on a persistent error (state stays resumable). */
export async function buildSeason(s: number, opts: AggOpts, info: Ready): Promise<"done" | "stopped"> {
  const model = await getState("agg:model");
  if (!model) throw new Error("no expected-stars model; run with --fit-model first (the aggregator does this itself unless a model exists)");
  const prev = await getState(`agg:${s}`);
  let cursor = ""; let acc = { chunks: 0, battles: 0, noBucket: 0, orphanAtk: 0, statsRows: 0, histRows: 0, tlRows: 0, groupRows: 0 };
  const startedAt = Date.now();
  if (prev?.status === "building" && prev.version === AGG_VERSION && prev.timeline === opts.timeline) { cursor = prev.cursor ?? ""; acc = { ...acc, ...prev.acc }; log("aggregator", `resuming ${iso(s)} after group ${cursor || "(start)"}`); }

  const groups = (await sql<{ group_tag: string }[]>`select group_tag from league_group where season_id = ${s} and tier_id between ${T_MIN} and ${T_MAX}
    order by group_tag collate "C"`).map((r) => r.group_tag);
  const [{ skipped }] = await sql<{ skipped: number }[]>`select count(*)::int skipped from league_group where season_id = ${s} and (tier_id is null or tier_id not between ${T_MIN} and ${T_MAX})`;
  const todo = cursor ? groups.filter((g) => g > cursor) : groups; // "C" collation order == JS string order for ASCII tags
  const base = { version: AGG_VERSION, timeline: opts.timeline, model: model.fitAt, startedAt: prev?.startedAt ?? new Date(startedAt).toISOString() };
  await setState(`agg:${s}`, { ...base, status: "building", cursor, acc, groups: groups.length });
  log("aggregator", `building ${iso(s)}: ${groups.length} groups (${todo.length} left), ${skipped} out-of-scope groups skipped, timeline=${opts.timeline}`);

  const tlWhere = opts.timeline === "off" ? "false" : tlFilter(opts);
  const t0 = Date.now();
  let doneThis = 0;
  for (let i = 0; i < todo.length; i += opts.chunkGroups) {
    if (stopFlag.stop) { log("aggregator", `stopping after chunk; progress saved (${iso(s)})`); return "stopped"; }
    const free = await freeGb(opts.diskPath);
    if (free < opts.minFreeGb) throw new Error(`only ${free.toFixed(1)} GB free on ${opts.diskPath} (< AGG_MIN_FREE_GB=${opts.minFreeGb}); stopped, progress saved`);
    const tags = todo.slice(i, i + opts.chunkGroups);
    cursor = tags[tags.length - 1];
    const c = await runChunk(s, tags, opts, tlWhere, (cnt) => { // cursor + counters are saved inside the chunk's own transaction
      const n = { ...acc, chunks: acc.chunks + 1, battles: acc.battles + cnt.battles, noBucket: acc.noBucket + cnt.noBucket, orphanAtk: acc.orphanAtk + cnt.orphanAtk,
        statsRows: acc.statsRows + cnt.stats, histRows: acc.histRows + cnt.hist, tlRows: acc.tlRows + cnt.tl, groupRows: acc.groupRows + cnt.groups };
      return { ...base, status: "building", cursor, acc: n, groups: groups.length };
    });
    acc = (await getState(`agg:${s}`)).acc;
    doneThis += tags.length;
    const rate = doneThis / ((Date.now() - t0) / 1000), left = todo.length - doneThis;
    log("aggregator", `${iso(s)} ${groups.length - left}/${groups.length} groups | ${c.battles.toLocaleString()} battles in chunk, ${(acc.battles).toLocaleString()} total | ${rate.toFixed(1)} groups/s | ETA ${(left / rate / 60).toFixed(1)} min`);
    if (opts.throttleMs) await sleep(opts.throttleMs);
  }

  // finalize: group basis + difficulty z within (tier, basis) cohorts of at least 30 groups
  await sql.begin(async (tx) => {
    await tx`update group_stats set basis = case when prior_n >= 0.5 * n then 'prior' else 'final' end where season_id = ${s}`;
    await tx`update group_stats g set difficulty_z = case when t.cnt >= 30 then (case when g.basis = 'prior' then g.avg_prior_trophies else g.avg_trophies end - t.m) / nullif(t.sd, 0) end,
        group_of_death = case when t.cnt >= 30 then ((case when g.basis = 'prior' then g.avg_prior_trophies else g.avg_trophies end - t.m) / nullif(t.sd, 0)) >= 2 end
      from (select tier_id, basis, avg(case when basis = 'prior' then avg_prior_trophies else avg_trophies end) m, stddev_pop(case when basis = 'prior' then avg_prior_trophies else avg_trophies end) sd, count(*) cnt
            from group_stats where season_id = ${s} group by 1, 2) t
      where g.season_id = ${s} and g.tier_id = t.tier_id and g.basis = t.basis`;
  });
  // reconciliation: every battle of the season is either processed here or belongs to an out-of-scope group
  const [{ total }] = await sql<{ total: number }[]>`select count(*)::int total from battle where season_id = ${s}`;
  const [{ oos }] = await sql<{ oos: number }[]>`select count(*)::int oos from battle b where b.season_id = ${s} and not exists
    (select 1 from league_group lg where lg.season_id = b.season_id and lg.group_tag = b.group_tag and lg.tier_id between ${T_MIN} and ${T_MAX})`;
  const delta = total - oos - acc.battles;
  if (delta !== 0) log("aggregator", `WARNING ${iso(s)}: battles processed ${acc.battles} + out-of-scope ${oos} != total ${total} (delta ${delta}); new battles landed during the build? it will be marked stale`);
  await sql.unsafe("analyze player_season_stats, player_hour_hist, group_stats, trophy_timeline, expected_stars_model");
  const [fl] = await sql<{ n: number }[]>`select count(*)::int n from group_member where season_id = ${s} and log_final`;
  await setState(`agg:${s}`, { ...base, status: "done", cursor, acc, groups: groups.length, battlesTotal: total, outOfScopeBattles: oos, delta, finalLogs: fl.n, members: info.members, coverage: +info.coverage.toFixed(4),
    doneAt: new Date().toISOString(), seconds: Math.round((Date.now() - startedAt) / 1000) });
  return "done";
}

async function runChunk(s: number, tags: string[], o: AggOpts, tlWhere: string, stateFor: (c: { battles: number; noBucket: number; orphanAtk: number; stats: number; hist: number; tl: number; groups: number }) => unknown) {
  return sql.begin(async (tx) => {
    await tx.unsafe(`set local work_mem = '${o.workMem}'`);
    await tx.unsafe(`set local statement_timeout = '30min'`);
    await tx.unsafe(`set local lock_timeout = '30s'`);
    await tx`create temp table be on commit drop as
      select b.group_tag, b.attacker_tag a, b.defender_tag d, b.battle_time t, b.stars, b.destruction dest, b.attacker_gain ag, b.defender_gain dg,
             ga.log_final a_final, gd.log_final d_final, (ga.player_tag is not null) a_ok, lg.tier_id,
             case when ga.trophies is not null and gd.trophies is not null then greatest(${-BUCKET}, least(${BUCKET}, floor((ga.trophies - gd.trophies) / 50.0)))::int end bkt
      from battle b
      left join group_member ga on ga.season_id = b.season_id and ga.group_tag = b.group_tag and ga.player_tag = b.attacker_tag
      left join group_member gd on gd.season_id = b.season_id and gd.group_tag = b.group_tag and gd.player_tag = b.defender_tag
      left join league_group lg on lg.season_id = b.season_id and lg.group_tag = b.group_tag
      where b.season_id = ${s} and b.group_tag = any(${tags})`;
    const [{ battles, noBucket, orphanAtk }] = await tx<{ battles: number; noBucket: number; orphanAtk: number }[]>`
      select count(*)::int battles, count(*) filter (where bkt is null)::int "noBucket", count(*) filter (where not a_ok)::int "orphanAtk" from be`;

    const stats = await tx`
      insert into player_season_stats (season_id, player_tag, tier_id, attacks, avg_stars, three_star_rate, hundred_rate, near_miss_rate, expected_stars, perf_vs_expected, log_complete)
      select ${s}, a, tier_id, count(*), avg(stars)::real, avg((stars = 3)::int)::real, avg((dest = 100)::int)::real, avg((stars = 2 and dest between 85 and 99)::int)::real,
             avg(e)::real, (avg(stars) filter (where e is not null) - avg(e))::real, bool_and(a_final)
      from (select be.*, case when be.bkt is not null then coalesce(m.exp_stars, mt.exp_stars) end e
            from be left join expected_stars_model m on m.tier_id = be.tier_id and m.diff_bucket = be.bkt
                    left join expected_stars_model mt on mt.tier_id = be.tier_id and mt.diff_bucket = 99
            where be.a_ok) x
      group by a, tier_id
      on conflict (season_id, player_tag) do update set tier_id = excluded.tier_id, attacks = excluded.attacks, avg_stars = excluded.avg_stars, three_star_rate = excluded.three_star_rate,
        hundred_rate = excluded.hundred_rate, near_miss_rate = excluded.near_miss_rate, expected_stars = excluded.expected_stars, perf_vs_expected = excluded.perf_vs_expected, log_complete = excluded.log_complete`;

    const hist = await tx`
      insert into player_hour_hist (season_id, player_tag, hour, n)
      select ${s}, a, extract(hour from t at time zone 'UTC')::smallint, count(*) from be group by 2, 3
      on conflict (season_id, player_tag, hour) do update set n = excluded.n`;

    let tl = { count: 0 };
    if (o.timeline !== "off") tl = await tx.unsafe(`
      insert into trophy_timeline (season_id, player_tag, seq, at, source, delta, trophies_after)
      select ${s}, p, row_number() over w, at, src, delta, (sum(delta) over (w rows between unbounded preceding and current row))::int
      from (select a p, t at, 'atk' src, d opp, ag::int delta from be where a_final and ${tlWhere}
            union all select d, t, 'def', a, dg::int from be where d_final and ${tlWhere}) e
      window w as (partition by p order by at, src, opp) -- opp makes ties at the same second deterministic
      on conflict (season_id, player_tag, seq) do update set at = excluded.at, source = excluded.source, delta = excluded.delta, trophies_after = excluded.trophies_after`) as any;

    const groups = await tx`
      with mem as (
        select gm.group_tag, gm.trophies, lg.tier_id, prev.trophies prev_tr,
               row_number() over (partition by gm.group_tag order by gm.trophies desc nulls last, gm.player_tag) rn
        from group_member gm
        join league_group lg on lg.season_id = gm.season_id and lg.group_tag = gm.group_tag
        left join player_season prev on prev.player_tag = gm.player_tag and prev.season_id = gm.season_id - ${WEEK} and prev.tier_id = lg.tier_id
        where gm.season_id = ${s} and gm.group_tag = any(${tags}))
      insert into group_stats (season_id, group_tag, tier_id, n, avg_trophies, stddev, top10_share, avg_prior_trophies, prior_n)
      select ${s}, group_tag, tier_id, count(*), avg(trophies)::real, stddev_pop(trophies)::real,
             (sum(trophies) filter (where rn <= 10)::numeric / nullif(sum(trophies), 0))::real, avg(prev_tr)::real, count(prev_tr)::int
      from mem group by group_tag, tier_id
      on conflict (season_id, group_tag) do update set tier_id = excluded.tier_id, n = excluded.n, avg_trophies = excluded.avg_trophies, stddev = excluded.stddev,
        top10_share = excluded.top10_share, avg_prior_trophies = excluded.avg_prior_trophies, prior_n = excluded.prior_n`;

    const res = { battles, noBucket, orphanAtk, stats: stats.count, hist: hist.count, tl: tl.count, groups: groups.count };
    await setStateOn(tx, `agg:${s}`, stateFor(res));
    return res;
  });
}
