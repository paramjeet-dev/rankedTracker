/**
 * Parquet archive of one season's raw data.
 *
 *   <ARCHIVE_DIR>/season=<id>/battles.parquet    every battle of the season, sorted by group_tag (one group = one contiguous run of row groups)
 *                          /members.parquet      group_member + the group's tier (reference copy, never dropped from Postgres)
 *                          /groups.parquet       league_group (reference copy)
 *                          /manifest.json        row counts, sizes, sha256, when, with which versions
 *
 * Lifecycle (system_state key 'archive:<season>'):  exported -> dropped   (restore: dropped -> exported)
 *   export   Postgres COPY -> temp CSV -> DuckDB -> sorted zstd Parquet, then verify (below). The partition is untouched.
 *   verify   recompute per-group checksums from the live partition AND from the Parquet file and compare them group by group.
 *   drop     verify again, then DETACH + DROP the Postgres partition (this is what frees the disk). Dry run unless apply=true.
 *   restore  Parquet -> CSV -> COPY into a fresh partition, then verify again.
 * Only `battle` partitions are ever dropped. The aggregator and the layers refuse to touch a dropped season (restore first).
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { once } from "node:events";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { sql, log, envNum, seasonState, layersState } from "@coc/core";

export const ARCHIVE_VERSION = 1;
const WEEK = 604800;
export const iso = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
const q = (p: string) => p.replace(/\\/g, "/").replace(/'/g, "''"); // DuckDB string literal, forward slashes also on Windows

export interface ArchiveCfg { dir: string; tmpDir: string; keep: number; memoryLimit: string; threads: number; zstdLevel: number }
export function archiveCfg(): ArchiveCfg {
  const dir = process.env.ARCHIVE_DIR;
  if (!dir) throw new Error("ARCHIVE_DIR is not set (put the archive on a different physical drive than Postgres if you can)");
  return { dir, tmpDir: process.env.ARCHIVE_TMP_DIR ?? path.join(dir, ".tmp"), keep: envNum("ARCHIVE_KEEP_SEASONS", 3),
    memoryLimit: process.env.ARCHIVE_MEMORY_LIMIT ?? "4GB", threads: envNum("ARCHIVE_THREADS", 4), zstdLevel: envNum("ARCHIVE_ZSTD_LEVEL", 6) };
}
const seasonDir = (c: ArchiveCfg, s: number) => path.join(c.dir, `season=${s}`);
const getState = async (k: string) => (await sql`select value from system_state where key = ${k}`)[0]?.value as any;
const setState = (k: string, v: unknown) => sql`insert into system_state (key, value, updated_at) values (${k}, ${sql.json(v as any)}, now())
  on conflict (key) do update set value = excluded.value, updated_at = now()`;
export const archiveState = (s: number) => getState(`archive:${s}`);

async function duck(c: ArchiveCfg): Promise<DuckDBConnection> {
  await fsp.mkdir(c.tmpDir, { recursive: true });
  const inst = await DuckDBInstance.create(":memory:");
  const conn = await inst.connect();
  await conn.run(`set memory_limit='${c.memoryLimit}'`); await conn.run(`set temp_directory='${q(path.join(c.tmpDir, "duck"))}'`);
  await conn.run(`set threads=${c.threads}`); await conn.run(`set TimeZone='UTC'`);
  return conn;
}
const rows = async (conn: DuckDBConnection, query: string) => (await conn.runAndReadAll(query)).getRowObjectsJson() as Record<string, any>[];

export async function sha256(file: string): Promise<string> {
  const h = crypto.createHash("sha256"); await pipeline(fs.createReadStream(file), h); return h.digest("hex");
}

// ---------------------------------------------------------------- what exists
export interface Candidate { season: number; pgBytes: number; pgRows: number; partition: boolean; agg: string; layers: string; archive: string; endedHoursAgo: number; olderThanKeep: boolean; eligible: boolean; why: string }

export async function listCandidates(c: ArchiveCfg | null, now = Date.now()): Promise<Candidate[]> {
  const keep = c?.keep ?? envNum("ARCHIVE_KEEP_SEASONS", 3);
  const seasons = (await sql<{ season_id: number }[]>`select season_id from season order by 1 desc`).map((r) => Number(r.season_id));
  const ended = seasons.filter((s) => now / 1000 >= s + WEEK);
  const keepSet = new Set(ended.slice(0, keep));
  const out: Candidate[] = [];
  for (const s of seasons) {
    const [p] = await sql<{ oid: string | null; bytes: string | null; rows: string | null }[]>`select to_regclass(${"battle_" + s})::text oid,
      pg_total_relation_size(to_regclass(${"battle_" + s}))::text bytes, (select reltuples::bigint::text from pg_class where relname = ${"battle_" + s}) rows`;
    const agg = await seasonState(s), lay = await layersState(s), ar = await archiveState(s);
    const isEnded = now / 1000 >= s + WEEK;
    const partition = !!p.oid;
    let why = "";
    if (!isEnded) why = "season not ended"; else if (!partition) why = ar?.status === "dropped" ? "already dropped" : "no partition";
    else if (keepSet.has(s)) why = `inside the newest ${keep} ended seasons (ARCHIVE_KEEP_SEASONS)`;
    else if (agg?.status !== "done") why = "aggregator not done"; else if (lay?.status !== "done") why = "layers not done (npm run layers -- --once)";
    out.push({ season: s, pgBytes: Number(p.bytes ?? 0), pgRows: Math.max(0, Number(p.rows ?? 0)), partition, agg: agg?.status ?? "-", layers: lay?.status ?? "-", archive: ar?.status ?? "-",
      endedHoursAgo: Math.round((now / 1000 - (s + WEEK)) / 3600), olderThanKeep: isEnded && !keepSet.has(s), eligible: why === "", why });
  }
  return out;
}

// ---------------------------------------------------------------- checksums (same arithmetic in Postgres and DuckDB)
const METRIC_COLS = ["n", "stars", "dest", "ag", "dg", "ar", "dr", "ag_n", "dg_n", "ar_n", "dr_n", "t_s", "t_us", "len"] as const;
type Metrics = Record<(typeof METRIC_COLS)[number], string>;

async function pgMetrics(s: number): Promise<Map<string, Metrics>> {
  const r = await sql.unsafe(`select group_tag g, count(*) n, sum(stars) stars, sum(destruction) dest, sum(coalesce(attacker_gain,0)) ag, sum(coalesce(defender_gain,0)) dg,
      sum(coalesce(atk_log_reported,0)) ar, sum(coalesce(def_log_reported,0)) dr, count(attacker_gain) ag_n, count(defender_gain) dg_n, count(atk_log_reported) ar_n, count(def_log_reported) dr_n,
      sum(floor(extract(epoch from battle_time))::bigint) t_s, sum((extract(epoch from battle_time) * 1000000)::bigint % 1000000) t_us,
      sum(length(attacker_tag) + length(defender_tag) + length(group_tag)) len
    from battle where season_id = ${Number(s)} group by group_tag`);
  return new Map(r.map((x: any) => [String(x.g), Object.fromEntries(METRIC_COLS.map((k) => [k, String(x[k] ?? 0)])) as Metrics]));
}
async function fileMetrics(conn: DuckDBConnection, file: string): Promise<Map<string, Metrics>> {
  const r = await rows(conn, `select group_tag g, count(*) n, sum(stars) stars, sum(destruction) dest, sum(coalesce(attacker_gain,0)) ag, sum(coalesce(defender_gain,0)) dg,
      sum(coalesce(atk_log_reported,0)) ar, sum(coalesce(def_log_reported,0)) dr, count(attacker_gain) ag_n, count(defender_gain) dg_n, count(atk_log_reported) ar_n, count(def_log_reported) dr_n,
      sum(epoch_us(battle_time) // 1000000) t_s, sum(epoch_us(battle_time) % 1000000) t_us, sum(length(attacker_tag) + length(defender_tag) + length(group_tag)) len
    from read_parquet('${q(file)}') group by group_tag`);
  return new Map(r.map((x) => [String(x.g), Object.fromEntries(METRIC_COLS.map((k) => [k, String(x[k] ?? 0)])) as Metrics]));
}
function diff(a: Map<string, Metrics>, b: Map<string, Metrics>): { groups: [number, number]; rows: [bigint, bigint]; mismatches: string[] } {
  const bad: string[] = []; let ra = 0n, rb = 0n;
  for (const [g, m] of a) { ra += BigInt(m.n); const o = b.get(g);
    if (!o) { bad.push(`${g}: missing on the other side`); continue; }
    for (const k of METRIC_COLS) if (BigInt(m[k]) !== BigInt(o[k])) { bad.push(`${g}.${k}: ${m[k]} vs ${o[k]}`); break; } }
  for (const [g, m] of b) { rb += BigInt(m.n); if (!a.has(g)) bad.push(`${g}: missing on the other side`); }
  return { groups: [a.size, b.size], rows: [ra, rb], mismatches: bad };
}

// ---------------------------------------------------------------- export
const BATTLE_PG = (s: number) => `select group_tag, attacker_tag, defender_tag, (extract(epoch from battle_time) * 1000000)::bigint ts_us, stars, destruction, attacker_gain, defender_gain, atk_log_reported, def_log_reported from battle where season_id = ${Number(s)}`;
const BATTLE_CSV_COLS = "group_tag VARCHAR, attacker_tag VARCHAR, defender_tag VARCHAR, ts_us BIGINT, stars SMALLINT, destruction SMALLINT, attacker_gain SMALLINT, defender_gain SMALLINT, atk_log_reported SMALLINT, def_log_reported SMALLINT";
const MEMBER_PG = (s: number) => `select gm.group_tag, gm.player_tag, gm.player_name, gm.clan_tag, gm.clan_name, gm.trophies, gm.attack_wins, gm.attack_losses, gm.defense_wins, gm.defense_losses, gm.log_final, lg.tier_id from group_member gm left join league_group lg on lg.season_id = gm.season_id and lg.group_tag = gm.group_tag where gm.season_id = ${Number(s)}`;
const MEMBER_CSV_COLS = "group_tag VARCHAR, player_tag VARCHAR, player_name VARCHAR, clan_tag VARCHAR, clan_name VARCHAR, trophies INTEGER, attack_wins INTEGER, attack_losses INTEGER, defense_wins INTEGER, defense_losses INTEGER, log_final BOOLEAN, tier_id INTEGER";
const GROUP_PG = (s: number) => `select group_tag, tier_id, probe_player_tag, (extract(epoch from discovered_at) * 1000000)::bigint discovered_us, (extract(epoch from roster_fetched_at) * 1000000)::bigint roster_us, members_total, logs_fetched from league_group where season_id = ${Number(s)}`;
const GROUP_CSV_COLS = "group_tag VARCHAR, tier_id INTEGER, probe_player_tag VARCHAR, discovered_us BIGINT, roster_us BIGINT, members_total INTEGER, logs_fetched INTEGER";

/** Postgres -> CSV through a cursor (postgres.js COPY streams occasionally never signal 'end'; a cursor is deterministic). NULL is written as \N. */
const NULL = "\\N";
const csvCell = (v: unknown): string => {
  if (v === null || v === undefined) return NULL;
  const s = typeof v === "boolean" ? (v ? "true" : "false") : String(v);
  return /[",\n\r]/.test(s) || s === NULL ? `"${s.replace(/"/g, '""')}"` : s;
};
async function pgToCsv(query: string, file: string) {
  const out = fs.createWriteStream(file);
  for await (const batch of sql.unsafe(query).cursor(20000)) {
    let buf = "";
    for (const r of batch as any[]) { let line = ""; let first = true; for (const k in r) { line += (first ? "" : ",") + csvCell(r[k]); first = false; } buf += line + "\n"; }
    if (!out.write(buf)) await once(out, "drain");
  }
  out.end(); await once(out, "finish");
}

export async function exportSeason(s: number, c: ArchiveCfg, o: { force?: boolean } = {}) {
  const cand = (await listCandidates(c)).find((x) => x.season === s);
  if (!cand) throw new Error(`season ${s} is not in the season table`);
  if (!cand.partition) throw new Error(`no battle_${s} partition (${cand.archive === "dropped" ? "already dropped; restore it first" : "nothing to export"})`);
  if (cand.endedHoursAgo < 0) throw new Error("season has not ended");
  if (cand.agg !== "done" && !o.force) throw new Error("aggregator has not finished this season (use --force to export anyway)");
  const [{ n: queued }] = await sql<{ n: number }[]>`select count(*)::int n from job where kind in ('roster','memberlog') and status = 'queued' and season_id = ${s}`;
  const [{ n: recent }] = await sql<{ n: number }[]>`select count(*)::int n from fetch_log where at > now() - interval '5 minutes' and season_id = ${s}`;
  if ((queued > 0 || recent > 0) && !o.force) throw new Error(`season is still being written (${queued} queued jobs, ${recent} API calls in the last 5 min)`);

  const dir = seasonDir(c, s), work = dir + ".part";
  await fsp.rm(work, { recursive: true, force: true }); await fsp.mkdir(work, { recursive: true }); await fsp.mkdir(c.tmpDir, { recursive: true });
  const conn = await duck(c); const t0 = Date.now(); const files: Record<string, any> = {};
  try {
    const parts: [string, string, string, string, string][] = [
      ["battles", BATTLE_PG(s), BATTLE_CSV_COLS,
       `select ${s}::BIGINT season_id, group_tag, attacker_tag, defender_tag, make_timestamp(ts_us) at time zone 'UTC' battle_time, stars, destruction, attacker_gain, defender_gain, atk_log_reported, def_log_reported from t order by group_tag, attacker_tag, ts_us, defender_tag`, "1000000"],
      ["members", MEMBER_PG(s), MEMBER_CSV_COLS, `select ${s}::BIGINT season_id, * from t order by group_tag, player_tag`, "500000"],
      ["groups", GROUP_PG(s), GROUP_CSV_COLS,
       `select ${s}::BIGINT season_id, group_tag, tier_id, probe_player_tag, make_timestamp(discovered_us) at time zone 'UTC' discovered_at, make_timestamp(roster_us) at time zone 'UTC' roster_fetched_at, members_total, logs_fetched from t order by group_tag`, "100000"],
    ];
    for (const [name, pgq, cols, sel, rg] of parts) {
      const csv = path.join(c.tmpDir, `${name}-${s}.csv`);
      log("archive", `${iso(s)} ${name}: Postgres -> CSV`);
      await pgToCsv(pgq, csv);
      log("archive", `${iso(s)} ${name}: CSV (${(fs.statSync(csv).size / 2 ** 30).toFixed(2)} GB) -> sorted zstd Parquet`);
      const out = path.join(work, `${name}.parquet`);
      await conn.run(`create or replace temp view t as select * from read_csv('${q(csv)}', header=false, columns={${cols.split(", ").map((x) => { const [n, ty] = x.split(" "); return `'${n}': '${ty}'`; }).join(", ")}}, delim=',', quote='"', escape='"', nullstr='\\N')`);
      await conn.run(`copy (${sel}) to '${q(out)}' (format parquet, compression zstd, compression_level ${c.zstdLevel}, row_group_size ${rg})`);
      await fsp.rm(csv, { force: true });
      files[name] = { bytes: fs.statSync(out).size, sha256: await sha256(out) };
    }
    // verification: group-by-group checksums of the live partition vs. the file just written
    const v = await verifyPair(s, conn, path.join(work, "battles.parquet"));
    if (v.mismatches.length) throw new Error(`verification FAILED (${v.mismatches.length} groups differ; first: ${v.mismatches.slice(0, 3).join(" | ")}). Nothing was published.`);
    for (const [name, query] of [["members", `select count(*) n, sum(trophies) tr from read_parquet('${q(path.join(work, "members.parquet"))}')`], ["groups", `select count(*) n, 0 tr from read_parquet('${q(path.join(work, "groups.parquet"))}')`]] as const) {
      const [f] = await rows(conn, query);
      const [pg] = name === "members" ? await sql<any[]>`select count(*)::text n, coalesce(sum(trophies),0)::text tr from group_member where season_id = ${s}` : await sql<any[]>`select count(*)::text n, '0' tr from league_group where season_id = ${s}`;
      if (String(f.n) !== pg.n || String(f.tr) !== pg.tr) throw new Error(`${name}: file has ${f.n} rows / ${f.tr}, Postgres has ${pg.n} / ${pg.tr}. Nothing was published.`);
      files[name].rows = Number(pg.n);
    }
    files.battles.rows = Number(v.rows[0]); files.battles.groups = v.groups[0];
    const manifest = { version: ARCHIVE_VERSION, season: s, seasonDate: iso(s), createdAt: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), pgBytes: cand.pgBytes, files,
      note: "battle_time is TIMESTAMPTZ (UTC, microseconds). Rows sorted by group_tag, attacker_tag, time." };
    await fsp.writeFile(path.join(work, "manifest.json"), JSON.stringify(manifest, null, 2));
    await fsp.rm(dir, { recursive: true, force: true }); await fsp.rename(work, dir);
    await setState(`archive:${s}`, { status: "exported", version: ARCHIVE_VERSION, dir, rows: files.battles.rows, parquetBytes: files.battles.bytes, pgBytes: cand.pgBytes, verifiedAt: new Date().toISOString(), exportedAt: manifest.createdAt });
    log("archive", `${iso(s)} exported: ${files.battles.rows.toLocaleString()} battles, Postgres partition ${(cand.pgBytes / 2 ** 30).toFixed(2)} GB -> battles.parquet ${(files.battles.bytes / 2 ** 30).toFixed(2)} GB (${(cand.pgBytes / files.battles.bytes).toFixed(1)}x), verified on ${v.groups[0].toLocaleString()} groups, ${manifest.seconds}s`);
    return manifest;
  } finally { conn.closeSync?.(); await fsp.rm(work, { recursive: true, force: true }).catch(() => {}); }
}

async function verifyPair(s: number, conn: DuckDBConnection, file: string) {
  const [a, b] = await Promise.all([pgMetrics(s), fileMetrics(conn, file)]);
  return diff(a, b);
}

/** Compare the live Postgres partition with the Parquet file on disk, group by group. */
export async function verifySeason(s: number, c: ArchiveCfg, o: { partitionRequired?: boolean } = {}) {
  const dir = seasonDir(c, s), file = path.join(dir, "battles.parquet"), mf = path.join(dir, "manifest.json");
  if (!fs.existsSync(file) || !fs.existsSync(mf)) throw new Error(`no archive at ${dir}`);
  const manifest = JSON.parse(await fsp.readFile(mf, "utf8"));
  const size = fs.statSync(file).size; const hash = await sha256(file);
  if (size !== manifest.files.battles.bytes || hash !== manifest.files.battles.sha256) throw new Error(`battles.parquet does not match its manifest (size ${size} vs ${manifest.files.battles.bytes}, sha256 ${hash === manifest.files.battles.sha256 ? "same" : "DIFFERENT"}): the file changed or is corrupt`);
  const conn = await duck(c);
  try {
    const [p] = await sql<{ oid: string | null }[]>`select to_regclass(${"battle_" + s})::text oid`;
    if (!p.oid) { if (o.partitionRequired !== false) throw new Error("the Postgres partition no longer exists; file integrity (sha256) is OK"); const f = await fileMetrics(conn, file); return { fileOnly: true, rows: [...f.values()].reduce((x, m) => x + BigInt(m.n), 0n), groups: f.size, mismatches: [] as string[] }; }
    const d = await verifyPair(s, conn, file);
    return { fileOnly: false, rows: d.rows[0], groups: d.groups[0], mismatches: d.mismatches, fileRows: d.rows[1], fileGroups: d.groups[1] };
  } finally { conn.closeSync?.(); }
}

// ---------------------------------------------------------------- drop
export async function dropSeason(s: number, c: ArchiveCfg, o: { apply: boolean; force?: boolean }) {
  const cand = (await listCandidates(c)).find((x) => x.season === s);
  if (!cand?.partition) throw new Error(`no battle_${s} partition to drop`);
  const st = await archiveState(s);
  if (st?.status !== "exported") throw new Error("this season has not been exported and verified (npm run archive -- export <id>)");
  if (!o.force) {
    if (cand.agg !== "done") throw new Error("aggregator not done for this season");
    if (cand.layers !== "done") throw new Error("layers not done for this season (npm run layers -- --once): after the drop, rebuilding them would need a restore");
    if (!cand.olderThanKeep) throw new Error(`season is inside the newest ${c.keep} ended seasons or not ended (ARCHIVE_KEEP_SEASONS); use --force to override`);
  }
  log("archive", `${iso(s)} re-verifying Postgres vs. Parquet right before the drop`);
  const v = await verifySeason(s, c);
  if (v.mismatches.length) throw new Error(`verification FAILED (${v.mismatches.length} groups differ; first: ${v.mismatches.slice(0, 3).join(" | ")}). Nothing dropped.`);
  const plan = { season: iso(s), partition: `battle_${s}`, rows: String(v.rows), freesGB: +(cand.pgBytes / 2 ** 30).toFixed(2), parquetGB: +(st.parquetBytes / 2 ** 30).toFixed(2), archive: st.dir };
  if (!o.apply) { log("archive", "DRY RUN (add --apply to drop):", plan); return plan; }
  await sql.begin(async (tx) => {
    await tx.unsafe("set local lock_timeout = '20s'");
    await tx.unsafe(`alter table battle detach partition battle_${Number(s)}`);
    await tx.unsafe(`drop table battle_${Number(s)}`);
    await tx`insert into system_state (key, value, updated_at) values (${`archive:${s}`}, ${tx.json({ ...st, status: "dropped", droppedAt: new Date().toISOString(), freedBytes: cand.pgBytes } as any)}, now())
      on conflict (key) do update set value = excluded.value, updated_at = now()`;
  });
  log("archive", `${iso(s)} DROPPED battle_${s}: ${plan.freesGB} GB freed`);
  return plan;
}

// ---------------------------------------------------------------- restore
export async function restoreSeason(s: number, c: ArchiveCfg) {
  const st = await archiveState(s);
  const dir = seasonDir(c, s), file = path.join(dir, "battles.parquet");
  if (!fs.existsSync(file)) throw new Error(`no archive at ${dir}`);
  const manifest = JSON.parse(await fsp.readFile(path.join(dir, "manifest.json"), "utf8"));
  if ((await sha256(file)) !== manifest.files.battles.sha256) throw new Error("battles.parquet does not match its manifest sha256: refusing to restore from a changed or corrupt file");
  await sql`select ensure_season(${s}::bigint)`;
  const [{ n }] = await sql.unsafe(`select count(*)::int n from battle_${Number(s)}`) as any;
  if (n > 0) throw new Error(`battle_${s} already holds ${n} rows; restore only fills an empty partition`);
  const conn = await duck(c); const csv = path.join(c.tmpDir, `restore-${s}.csv`);
  try {
    log("archive", `${iso(s)} Parquet -> CSV`);
    await conn.run(`copy (select season_id, group_tag, attacker_tag, defender_tag, battle_time, stars, destruction, attacker_gain, defender_gain, atk_log_reported, def_log_reported from read_parquet('${q(file)}')) to '${q(csv)}' (format csv, header false)`);
    log("archive", `${iso(s)} CSV -> Postgres (${(fs.statSync(csv).size / 2 ** 30).toFixed(2)} GB)`);
    const w = await sql.unsafe(`copy battle_${Number(s)} (season_id, group_tag, attacker_tag, defender_tag, battle_time, stars, destruction, attacker_gain, defender_gain, atk_log_reported, def_log_reported) from stdin with (format csv)`).writable();
    await pipeline(fs.createReadStream(csv), w);
    await sql.unsafe(`analyze battle_${Number(s)}`);
    const v = await verifySeason(s, c);
    if (v.mismatches.length) throw new Error(`restore verification FAILED (${v.mismatches.length} groups differ; first: ${v.mismatches.slice(0, 3).join(" | ")})`);
    await setState(`archive:${s}`, { ...(st ?? {}), status: "exported", restoredAt: new Date().toISOString(), verifiedAt: new Date().toISOString(), dir });
    log("archive", `${iso(s)} restored ${v.rows.toLocaleString()} battles into battle_${s}; the aggregator and layers can use this season again`);
    return { rows: String(v.rows) };
  } finally { conn.closeSync?.(); await fsp.rm(csv, { force: true }); }
}
