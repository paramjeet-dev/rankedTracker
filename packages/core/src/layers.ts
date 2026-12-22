/**
 * Derived layers v1. Runs AFTER the aggregator has finished a season (it reuses the aggregator's `player_season_stats` for tie-breaks and the frozen
 * `expected_stars_model`). Reads layers A/B/C + aggregator tables, writes ONLY:
 *   player_season_profile   defense profile + strength of schedule per player and season
 *   promotion_rank_stats    outcome (promoted / stayed / demoted) by final rank in the group
 *   league_rules_empirical  promotion / demotion counts per tier learned from those outcomes
 *   group_cutoffs           per group: trophies at the promotion and demotion line, gap, ties, bubble size
 *   + system_state keys 'layers:<season>'
 *
 * Same safety model as the aggregator: chunked by group (one transaction per chunk, cursor saved inside it), upserts, resumable, Ctrl+C safe,
 * shared advisory lock (never runs at the same time as the aggregator), disk guard, statement timeout.
 */
import { sql } from "./db.js";
import { log } from "./config.js";
import { type AggOpts, stopFlag, iso, freeGb, seasonState, AGG_VERSION } from "./aggregate.js";

export const LAYERS_VERSION = 1;
export const RULES_VERSION = 3; // bump to re-learn the rules and cutoffs of finished seasons WITHOUT rebuilding the (slow) player profiles // bump when the logic changes: done seasons then rebuild
const WEEK = 604800, T_MIN = 105000026, T_MAX = 105000033, BUCKET = 12, FULL = 100, BUBBLE = 40; // BUBBLE: one 3-star attack is worth 40 trophies
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const getState = async (k: string) => (await sql`select value from system_state where key = ${k}`)[0]?.value as any;
const setStateOn = (db: any, k: string, v: unknown) => db`insert into system_state (key, value, updated_at) values (${k}, ${db.json(v as any)}, now())
  on conflict (key) do update set value = excluded.value, updated_at = now()`;
export const layersState = (s: number) => getState(`layers:${s}`);

export async function purgeLayers(s: number) {
  for (const t of ["player_season_profile", "promotion_rank_stats", "league_rules_empirical", "group_cutoffs"]) {
    const r = await sql.unsafe(`delete from ${t} where season_id = ${Number(s)}`);
    log("layers", `purged ${t} for ${iso(s)}: ${r.count.toLocaleString()} rows`);
  }
  await sql`delete from system_state where key = ${`layers:${s}`}`;
}

export interface LayersInfo { season: number; ready: boolean; reason: string; nextRows: number; members: number; }

/** Cheap checks only. */
export async function inspectLayers(s: number): Promise<LayersInfo> {
  const agg = await seasonState(s);
  const [m] = await sql<{ n: number }[]>`select count(*)::int n from group_member where season_id = ${s}`;
  const [a] = await sql<{ n: number }[]>`select count(*)::int n from player_season where season_id = ${s + WEEK}`;
  const [b] = await sql<{ n: number }[]>`select count(*)::int n from group_member where season_id = ${s + WEEK}`;
  const base = { season: s, members: m.n, nextRows: Math.max(a.n, b.n) };
  const arch = await getState(`archive:${s}`);
  if (arch?.status === "dropped") return { ...base, ready: false, reason: "raw battles are archived (restore the partition first: npm run archive -- restore <id>)" };
  if (!agg || agg.status !== "done") return { ...base, ready: false, reason: "aggregator has not finished this season" };
  if (agg.version !== AGG_VERSION) return { ...base, ready: false, reason: "aggregator version changed: rebuild the aggregator first" };
  const [q] = await sql<{ n: number }[]>`select count(*)::int n from job where kind in ('roster', 'memberlog') and status = 'queued' and season_id = ${s}`;
  if (q.n > 0) return { ...base, ready: false, reason: `${q.n} roster/memberlog jobs queued` };
  const [{ n: model }] = await sql<{ n: number }[]>`select count(*)::int n from expected_stars_model`;
  if (!model) return { ...base, ready: false, reason: "no expected-stars model" };
  return { ...base, ready: true, reason: "ready" };
}

/** build | resume | stale | up to date | wait (what the plan prints). */
export function layersAction(info: LayersInfo, st: any, agg: any, rebuild: boolean): string {
  if (!info.ready) return "wait";
  if (rebuild) return "build";
  if (!st) return "build";
  if (st.status === "building") return st.version === LAYERS_VERSION ? "resume" : "build";
  if (st.version !== LAYERS_VERSION) return "build";
  if (st.aggDoneAt !== agg?.doneAt) return "STALE -> rebuild (aggregator rebuilt)";
  if (st.rulesVersion !== RULES_VERSION) return "rules refresh (re-learn rules + cutoffs only)";
  if (!st.rulesAllObserved && info.nextRows > st.nextRows * 1.2 + 1000) return "STALE -> rebuild (next-season outcomes arrived)";
  return "up to date";
}

type RankRow = { tier_id: number; rank: number; n: number; promoted: number; stayed: number; demoted: number };
interface Rule { promote_n: number; demote_n: number; promote_basis: string; demote_basis: string; groups: number; known_share: number }


/** Pure rule detection for one tier from outcomes by final rank (groups of 100). Exported for tests. */
export function deriveTierRule(groups: number, rk: Map<number, RankRow>) {
  const g = { groups };
  // sample size, not coverage: the bottom ranks are less often seen next season (inactive players) but the promoted/demoted share among those seen is still exact
  const enough = (r?: RankRow) => !!r && r.n >= Math.max(20, 0.2 * g.groups);
  let pn = 0, dn = 0, pObs = false, dObs = false, pInf = false, dInf = false;
  if (g.groups >= 30 && enough(rk.get(1))) { for (let r = 1; r <= FULL; r++) { const x = rk.get(r); if (enough(x) && x!.promoted / x!.n >= 0.5) pn = r; else break; } pObs = pn >= 5 && pn <= 80; }
  if (g.groups >= 30 && enough(rk.get(FULL))) { for (let r = FULL; r >= 1; r--) { const x = rk.get(r); if (enough(x) && x!.demoted / x!.n >= 0.5) dn++; else break; } dObs = dn >= 5 && dn <= 60; }
  // A side that leads OUT of the tracked tiers (promotion from 33, demotion from 26) cannot be observed, but its players vanish from the next-season data:
  // the number of ranks at the edge whose known count collapses is the rule.
  if (g.groups >= 30 && (!pObs || !dObs)) {
    const mid = [...Array(21).keys()].map((i) => rk.get(40 + i)?.n ?? 0).sort((a, b) => a - b)[10]; // median known count in the middle ranks
    if (mid >= Math.max(20, 0.5 * g.groups)) {
      if (!pObs) { let k = 0; while (k < FULL && (rk.get(k + 1)?.n ?? 0) < 0.2 * mid) k++; if (k >= 5 && k <= 80 && (rk.get(k + 1)?.n ?? 0) >= 0.5 * mid) { pn = k; pInf = true; } }
      if (!dObs) { let k = 0; while (k < FULL && (rk.get(FULL - k)?.n ?? 0) < 0.2 * mid) k++; if (k >= 5 && k <= 60 && (rk.get(FULL - k)?.n ?? 0) >= 0.3 * mid) { dn = k; dInf = true; } }
    }
  }
  return { pn, dn, pObs, dObs, pInf, dInf };
}

/** Learn the promotion / demotion counts per tier from what actually happened to the players of groups with exactly 100 members. */
export async function learnRules(s: number, reuse = false): Promise<{ rules: Map<number, Rule>; allObserved: boolean; outcomeShare: number }> {
  const stored = reuse ? await sql<RankRow[]>`select tier_id, rank, n, promoted, stayed, demoted from promotion_rank_stats where season_id = ${s}` : [];
  const rows = stored.length ? await (async () => {
    // fast path: the outcome query was already run for this season (promotion_rank_stats is kept), only the rule detection is repeated
    const g = await sql<{ tier_id: number; groups: number }[]>`select tier_id, count(*)::int groups from league_group where season_id = ${s} and members_total = ${FULL} and tier_id between ${T_MIN} and ${T_MAX} group by 1`;
    const known = new Map<number, number>(); for (const r of stored) known.set(Number(r.tier_id), (known.get(Number(r.tier_id)) ?? 0) + r.n);
    return { groups: g.map((x) => ({ tier_id: x.tier_id, groups: x.groups, members: x.groups * FULL, known: known.get(Number(x.tier_id)) ?? 0 })), rank: stored };
  })() : await sql.begin(async (tx) => {
    await tx.unsafe(`set local statement_timeout = '30min'`);
    await tx.unsafe(`set local work_mem = '256MB'`);
    await tx`delete from promotion_rank_stats where season_id = ${s}`;
    await tx`create temp table outc on commit drop as
      with rk as (
        select gm.group_tag, gm.player_tag, lg.tier_id,
               row_number() over (partition by gm.group_tag order by gm.trophies desc nulls last, coalesce(st.avg_stars, 0) desc, gm.player_tag)::int rank,
               count(*) over (partition by gm.group_tag)::int n
        from group_member gm
        join league_group lg on lg.season_id = gm.season_id and lg.group_tag = gm.group_tag
        left join player_season_stats st on st.season_id = gm.season_id and st.player_tag = gm.player_tag
        where gm.season_id = ${s} and lg.tier_id between ${T_MIN} and ${T_MAX})
      select rk.tier_id, rk.rank, coalesce(
               (select ps.tier_id from player_season ps where ps.season_id = ${s + WEEK} and ps.player_tag = rk.player_tag),
               (select lg2.tier_id from group_member g2 join league_group lg2 on lg2.season_id = g2.season_id and lg2.group_tag = g2.group_tag
                 where g2.season_id = ${s + WEEK} and g2.player_tag = rk.player_tag limit 1)) nxt
      from rk where rk.n = ${FULL}`;
    await tx`insert into promotion_rank_stats (season_id, tier_id, rank, n, promoted, stayed, demoted)
      select ${s}, tier_id, rank, count(*)::int, count(*) filter (where nxt > tier_id)::int, count(*) filter (where nxt = tier_id)::int, count(*) filter (where nxt < tier_id)::int
      from outc where nxt is not null group by tier_id, rank`;
    const groups = await tx<{ tier_id: number; groups: number; members: number; known: number }[]>`
      select tier_id, count(*) filter (where rank = 1)::int groups, count(*)::int members, count(nxt)::int known from outc group by tier_id`;
    const rank = await tx<RankRow[]>`select tier_id, rank, n, promoted, stayed, demoted from promotion_rank_stats where season_id = ${s}`;
    return { groups, rank };
  });
  const prevPromo = new Map<number, number>(), prevDemo = new Map<number, number>();
  // carry sources are separate: a tier may have an observed promote side but not an observed demote side in an earlier season
  for (const r of await sql<{ tier_id: number; promote_n: number }[]>`select distinct on (tier_id) tier_id, promote_n from league_rules_empirical where season_id < ${s} and promote_basis in ('observed','inferred') order by tier_id, season_id desc`) prevPromo.set(r.tier_id, r.promote_n);
  for (const r of await sql<{ tier_id: number; demote_n: number }[]>`select distinct on (tier_id) tier_id, demote_n from league_rules_empirical where season_id < ${s} and demote_basis in ('observed','inferred') order by tier_id, season_id desc`) prevDemo.set(r.tier_id, r.demote_n);
  const cfg = new Map((await sql<{ tier_id: number; promote_rate: number; demote_rate: number }[]>`select tier_id, promote_rate, demote_rate from league_tier`).map((r) => [Number(r.tier_id), r]));

  const rules = new Map<number, Rule>();
  let allObserved = true, known = 0, total = 0;
  for (const g of rows.groups) {
    const t = Number(g.tier_id); known += g.known; total += g.members;
    const rk = new Map(rows.rank.filter((r) => Number(r.tier_id) === t).map((r) => [r.rank, r]));
    const { pn, dn, pObs, dObs, pInf, dInf } = deriveTierRule(g.groups, rk);
    const c = cfg.get(t);
    const promote_n = pObs || pInf ? pn : prevPromo.get(t) ?? 0; // 0 = not determined: no line is drawn rather than a guessed one
    const demote_n = dObs || dInf ? dn : prevDemo.get(t) ?? 0;
    const promote_basis = pObs ? "observed" : pInf ? "inferred" : prevPromo.has(t) ? "carried" : "unknown", demote_basis = dObs ? "observed" : dInf ? "inferred" : prevDemo.has(t) ? "carried" : "unknown";
    if (!(pObs || pInf) || !(dObs || dInf)) allObserved = false; // 'observed' or 'inferred' on both sides counts as resolved
    rules.set(t, { promote_n, demote_n, promote_basis, demote_basis, groups: g.groups, known_share: g.members ? g.known / g.members : 0 });
  }
  // tiers with fewer than 100-member groups still need a rule row for the cutoffs step
  for (const t of (await sql<{ tier_id: number }[]>`select distinct tier_id from league_group where season_id = ${s} and tier_id between ${T_MIN} and ${T_MAX}`).map((r) => Number(r.tier_id))) {
    if (rules.has(t)) continue;
    const c = cfg.get(t); allObserved = false;
    rules.set(t, { promote_n: prevPromo.get(t) ?? 0, demote_n: prevDemo.get(t) ?? 0,
      promote_basis: prevPromo.has(t) ? "carried" : "unknown", demote_basis: prevDemo.has(t) ? "carried" : "unknown", groups: 0, known_share: 0 });
  }
  await sql.begin(async (tx) => {
    await tx`delete from league_rules_empirical where season_id = ${s}`;
    for (const [t, r] of rules) await tx`insert into league_rules_empirical (season_id, tier_id, groups, promote_n, demote_n, promote_basis, demote_basis, known_share)
      values (${s}, ${t}, ${r.groups}, ${r.promote_n}, ${r.demote_n}, ${r.promote_basis}, ${r.demote_basis}, ${r.known_share})`;
  });
  return { rules, allObserved, outcomeShare: total ? known / total : 0 };
}

export async function buildLayers(s: number, opts: AggOpts, info: LayersInfo): Promise<"done" | "stopped"> {
  const agg = await seasonState(s);
  const prev = await layersState(s);
  const startedAt = Date.now();
  let cursor = "", acc = { chunks: 0, battles: 0, profileRows: 0, cutoffRows: 0 }, meta: any = {};
  if (prev?.status === "building" && prev.version === LAYERS_VERSION && prev.aggDoneAt === agg.doneAt) { cursor = prev.cursor ?? ""; acc = { ...acc, ...prev.acc }; meta = prev.meta ?? {}; log("layers", `resuming ${iso(s)} after group ${cursor || "(start)"}`); }
  const base = { version: LAYERS_VERSION, rulesVersion: RULES_VERSION, aggDoneAt: agg.doneAt, startedAt: prev?.startedAt ?? new Date(startedAt).toISOString(), nextRows: info.nextRows };

  if (!meta.rulesDone) {
    log("layers", `${iso(s)}: learning promotion rules from next-season outcomes (${info.nextRows.toLocaleString()} next-season rows known)`);
    const r = await learnRules(s);
    meta = { rulesDone: true, rulesAllObserved: r.allObserved, outcomeShare: +r.outcomeShare.toFixed(4) };
    for (const [t, x] of [...r.rules].sort()) log("layers", `  tier ${t - T_MIN + 26}: promote ${x.promote_n} (${x.promote_basis}), demote ${x.demote_n} (${x.demote_basis}), ${x.groups} groups, ${(100 * x.known_share).toFixed(0)}% outcomes known`);
    await setStateOn(sql, `layers:${s}`, { ...base, status: "building", cursor, acc, meta });
  }

  const groups = (await sql<{ group_tag: string }[]>`select group_tag from league_group where season_id = ${s} and tier_id between ${T_MIN} and ${T_MAX} order by group_tag collate "C"`).map((r) => r.group_tag);
  const todo = cursor ? groups.filter((g) => g > cursor) : groups;
  log("layers", `building ${iso(s)}: ${groups.length} groups (${todo.length} left)`);
  const t0 = Date.now(); let done = 0;
  for (let i = 0; i < todo.length; i += opts.chunkGroups) {
    if (stopFlag.stop) { log("layers", `stopping after chunk; progress saved (${iso(s)})`); return "stopped"; }
    const free = await freeGb(opts.diskPath);
    if (free < opts.minFreeGb) throw new Error(`only ${free.toFixed(1)} GB free on ${opts.diskPath} (< AGG_MIN_FREE_GB=${opts.minFreeGb}); stopped, progress saved`);
    const tags = todo.slice(i, i + opts.chunkGroups); cursor = tags[tags.length - 1];
    const c = await runChunk(s, tags, opts, (cnt) => ({ ...base, status: "building", cursor, meta,
      acc: { chunks: acc.chunks + 1, battles: acc.battles + cnt.battles, profileRows: acc.profileRows + cnt.profile, cutoffRows: acc.cutoffRows + cnt.cutoffs } }));
    acc = (await layersState(s)).acc; done += tags.length;
    const rate = done / ((Date.now() - t0) / 1000), left = todo.length - done;
    log("layers", `${iso(s)} ${groups.length - left}/${groups.length} groups | ${c.battles.toLocaleString()} battles in chunk | ${rate.toFixed(1)} groups/s | ETA ${(left / rate / 60).toFixed(1)} min`);
    if (opts.throttleMs) await sleep(opts.throttleMs);
  }
  await sql.unsafe("analyze player_season_profile, group_cutoffs, promotion_rank_stats, league_rules_empirical");
  await setStateOn(sql, `layers:${s}`, { ...base, status: "done", cursor, acc, groups: groups.length, rulesAllObserved: meta.rulesAllObserved, outcomeShare: meta.outcomeShare,
    doneAt: new Date().toISOString(), seconds: Math.round((Date.now() - startedAt) / 1000) });
  return "done";
}

async function runChunk(s: number, tags: string[], o: AggOpts, stateFor: (c: { battles: number; profile: number; cutoffs: number }) => unknown) {
  return sql.begin(async (tx) => {
    await tx.unsafe(`set local work_mem = '${o.workMem}'`);
    await tx.unsafe(`set local statement_timeout = '30min'`);
    await tx.unsafe(`set local lock_timeout = '30s'`);
    await makeMr(tx, s, tags);
    await tx`create temp table gs on commit drop as
      select group_tag, count(trophies)::int tn, sum(trophies)::float8 sum_tr, stddev_pop(trophies)::float8 sd from mr group by 1`;
    await tx`create temp table be on commit drop as
      select b.attacker_tag a, b.defender_tag d, b.stars, b.destruction dest, b.defender_gain dg,
             ma.trophies a_tr, md.trophies d_tr, md.rk d_rk, md.n d_n, coalesce(ma.tier_id, md.tier_id) tier_id, ma.group_tag a_group,
             (ma.player_tag is not null) a_ok, (md.player_tag is not null) d_ok, md.log_final d_final,
             case when ma.trophies is not null and md.trophies is not null then greatest(${-BUCKET}, least(${BUCKET}, floor((ma.trophies - md.trophies) / 50.0)))::int end bkt
      from battle b
      left join mr ma on ma.group_tag = b.group_tag and ma.player_tag = b.attacker_tag
      left join mr md on md.group_tag = b.group_tag and md.player_tag = b.defender_tag
      where b.season_id = ${s} and b.group_tag = any(${tags})`;
    const [{ battles }] = await tx<{ battles: number }[]>`select count(*)::int battles from be`;

    const prof = await tx`
      with ex as (
        select be.*, case when be.bkt is not null then coalesce(m.exp_stars, mt.exp_stars) end e
        from be left join expected_stars_model m on m.tier_id = be.tier_id and m.diff_bucket = be.bkt
                left join expected_stars_model mt on mt.tier_id = be.tier_id and mt.diff_bucket = 99),
      def as (
        select d p, tier_id, count(*)::int defenses, avg(stars)::real avg_stars_conceded, avg((stars = 3)::int)::real three_star_conceded_rate, avg((stars = 0)::int)::real hold_rate,
               avg(dest)::real avg_destruction_conceded, avg(e)::real expected_stars_conceded, (avg(stars) filter (where e is not null) - avg(e))::real def_vs_expected,
               avg(a_tr)::real avg_attacker_trophies, avg(dg)::real avg_def_gain, bool_and(d_final) def_log_complete
        from ex where d_ok group by d, tier_id),
      sos as (
        select a p, tier_id, a_group, count(*)::int k, avg(d_tr)::real avg_opp_trophies, avg(d_tr - a_tr)::real avg_opp_diff, avg(d_rk::real / d_n)::real avg_opp_rank_pct
        from ex where a_ok and d_ok and d_tr is not null group by a, tier_id, a_group),
      j as (
        select coalesce(def.p, sos.p) p, coalesce(def.tier_id, sos.tier_id) tier_id, def.defenses, def.avg_stars_conceded, def.three_star_conceded_rate, def.hold_rate,
               def.avg_destruction_conceded, def.expected_stars_conceded, def.def_vs_expected, def.avg_attacker_trophies, def.avg_def_gain, def.def_log_complete, sos.k, sos.avg_opp_trophies, sos.avg_opp_diff, sos.avg_opp_rank_pct,
               (sos.avg_opp_trophies - (gs.sum_tr - mp.trophies) / nullif(gs.tn - 1, 0)) sos_delta, gs.sd, sos.k sk
        from def full join sos on sos.p = def.p and sos.tier_id = def.tier_id
        left join mr mp on mp.player_tag = coalesce(def.p, sos.p)
        left join gs on gs.group_tag = mp.group_tag)
      insert into player_season_profile (season_id, player_tag, tier_id, defenses, avg_stars_conceded, three_star_conceded_rate, hold_rate, avg_destruction_conceded, expected_stars_conceded,
        def_vs_expected, avg_attacker_trophies, avg_def_gain, def_log_complete, sos_attacks, avg_opp_trophies, avg_opp_diff, avg_opp_rank_pct, sos_delta, sos_z)
      select ${s}, p, tier_id, defenses, avg_stars_conceded, three_star_conceded_rate, hold_rate, avg_destruction_conceded, expected_stars_conceded,
             def_vs_expected, avg_attacker_trophies, avg_def_gain, def_log_complete, k, avg_opp_trophies, avg_opp_diff, avg_opp_rank_pct, sos_delta::real,
             (sos_delta / nullif(sd / sqrt(sk::float8), 0))::real
      from j
      on conflict (season_id, player_tag) do update set tier_id = excluded.tier_id, defenses = excluded.defenses, avg_stars_conceded = excluded.avg_stars_conceded,
        three_star_conceded_rate = excluded.three_star_conceded_rate, hold_rate = excluded.hold_rate, avg_destruction_conceded = excluded.avg_destruction_conceded,
        expected_stars_conceded = excluded.expected_stars_conceded, def_vs_expected = excluded.def_vs_expected, avg_attacker_trophies = excluded.avg_attacker_trophies,
        avg_def_gain = excluded.avg_def_gain, def_log_complete = excluded.def_log_complete, sos_attacks = excluded.sos_attacks, avg_opp_trophies = excluded.avg_opp_trophies,
        avg_opp_diff = excluded.avg_opp_diff, avg_opp_rank_pct = excluded.avg_opp_rank_pct, sos_delta = excluded.sos_delta, sos_z = excluded.sos_z`;

    const cut = await upsertCutoffs(tx, s);

    const res = { battles, profile: prof.count, cutoffs: cut.count };
    await setStateOn(tx, `layers:${s}`, stateFor(res));
    return res;
  });
}

/** temp table `mr`: the members of the given groups with their final rank (same tie-break as derivePlayerSeasons: trophies, then average attack stars) */
async function makeMr(tx: any, s: number, tags: string[]) {
    await tx`create temp table mr on commit drop as
      select gm.group_tag, gm.player_tag, gm.trophies, gm.log_final, lg.tier_id,
             row_number() over (partition by gm.group_tag order by gm.trophies desc nulls last, coalesce(st.avg_stars, 0) desc, gm.player_tag)::int rk,
             count(*) over (partition by gm.group_tag)::int n
      from group_member gm
      join league_group lg on lg.season_id = gm.season_id and lg.group_tag = gm.group_tag
      left join player_season_stats st on st.season_id = gm.season_id and st.player_tag = gm.player_tag
      where gm.season_id = ${s} and gm.group_tag = any(${tags}) and lg.tier_id between ${T_MIN} and ${T_MAX}`;
  await tx`create index on mr (group_tag, player_tag)`;
}

/** group_cutoffs for the groups in `mr`, using league_rules_empirical of the season */
async function upsertCutoffs(tx: any, s: number) {
  return tx`
      with r as (select mr.*, ((ru.promote_n * mr.n + ${FULL - 1}) / ${FULL})::int pn, ((ru.demote_n * mr.n + ${FULL - 1}) / ${FULL})::int dn
                 from mr join league_rules_empirical ru on ru.season_id = ${s} and ru.tier_id = mr.tier_id),
      c as (select group_tag, tier_id, n, pn, dn,
                   max(trophies) filter (where rk = pn and pn > 0) pl, max(trophies) filter (where rk = pn + 1 and pn > 0) pnx,
                   max(trophies) filter (where rk = n - dn + 1 and dn > 0) dl, max(trophies) filter (where rk = n - dn and dn > 0) dpv
            from r group by 1, 2, 3, 4, 5),
      bub as (select c.group_tag, count(*) filter (where abs(r.trophies - c.pl) <= ${BUBBLE})::int pb, count(*) filter (where abs(r.trophies - c.dl) <= ${BUBBLE})::int db
              from c join r on r.group_tag = c.group_tag group by 1)
      insert into group_cutoffs (season_id, group_tag, tier_id, n, promote_n, demote_n, promote_line, promote_next, promote_gap, promote_tied, promote_bubble,
                                 demote_line, demote_prev, demote_gap, demote_tied, demote_bubble)
      select ${s}, c.group_tag, c.tier_id, c.n, c.pn, c.dn, c.pl, c.pnx, c.pl - c.pnx, c.pl = c.pnx, bub.pb, c.dl, c.dpv, c.dpv - c.dl, c.dl = c.dpv, bub.db
      from c join bub using (group_tag)
      on conflict (season_id, group_tag) do update set tier_id = excluded.tier_id, n = excluded.n, promote_n = excluded.promote_n, demote_n = excluded.demote_n,
        promote_line = excluded.promote_line, promote_next = excluded.promote_next, promote_gap = excluded.promote_gap, promote_tied = excluded.promote_tied,
        promote_bubble = excluded.promote_bubble, demote_line = excluded.demote_line, demote_prev = excluded.demote_prev, demote_gap = excluded.demote_gap,
        demote_tied = excluded.demote_tied, demote_bubble = excluded.demote_bubble`;
}

/** Re-learn the rules and recompute group_cutoffs of a finished season. Does NOT touch player_season_profile (the slow part). */
export async function refreshRules(s: number, opts: AggOpts): Promise<"done" | "stopped"> {
  const st = await layersState(s);
  log("layers", `${iso(s)}: re-learning promotion rules (rules v${RULES_VERSION}) and recomputing group cutoffs`);
  const reuse = st?.rulesVersion === 2; // the outcome statistics of rules v2 are still valid: only the rule detection and the cutoffs change in v3
  const r = await learnRules(s, reuse);
  for (const [t, x] of [...r.rules].sort()) log("layers", `  tier ${t - T_MIN + 26}: promote ${x.promote_n} (${x.promote_basis}), demote ${x.demote_n} (${x.demote_basis}), ${x.groups} groups, ${(100 * x.known_share).toFixed(0)}% outcomes known`);
  const groups = (await sql<{ group_tag: string }[]>`select group_tag from league_group where season_id = ${s} and tier_id between ${T_MIN} and ${T_MAX} order by group_tag collate "C"`).map((g) => g.group_tag);
  for (let i = 0; i < groups.length; i += opts.chunkGroups) {
    if (stopFlag.stop) { log("layers", "stopping; run again to redo the cutoffs (cheap, idempotent)"); return "stopped"; }
    const tags = groups.slice(i, i + opts.chunkGroups);
    await sql.begin(async (tx) => {
      await tx.unsafe(`set local work_mem = '${opts.workMem}'`); await tx.unsafe(`set local statement_timeout = '30min'`);
      await makeMr(tx, s, tags); await upsertCutoffs(tx, s);
    });
    if (opts.throttleMs) await sleep(opts.throttleMs);
  }
  await setStateOn(sql, `layers:${s}`, { ...st, rulesVersion: RULES_VERSION, rulesAllObserved: r.allObserved, outcomeShare: +r.outcomeShare.toFixed(4), rulesRefreshedAt: new Date().toISOString() });
  log("layers", `${iso(s)}: rules and cutoffs refreshed (${groups.length} groups)`);
  return "done";
}
