/**
 * Static site data for Cloudflare R2 (no server): bucketed gzip JSON built from the SQLite shards (core.sqlite, names.sqlite, season-<id>.sqlite).
 *
 *   manifest.json                              seasons (id, date, ver, coverage) + names version   (the only mutable file, short cache)
 *   p/<season>-<ver>/<0..4095>.json.gz         { "<tag>": [row...] }           bucket = fnv1a(tag) % 4096
 *   g/<season>-<ver>/<0..511>.json.gz          { "<group tag>": {header..., m: [member...]} }   bucket = fnv1a(group) % 512
 *   t/<season>-<ver>.json.gz                   season overview: tier summaries, learned rules, top lists per tier
 *   n/<nver>/<0..4095>.json.gz                 { "<tag>": [name, clan, lastSeason] }
 *   s/<nver>/index.json.gz + s/<nver>/<hex>.json.gz   name prefix search: leaf prefixes and their entries
 * Everything except manifest.json is immutable (versioned path), so it can be cached forever. Bucket functions live in apps/web/public/lib.js (shared with the browser).
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { log } from "@coc/core";
import { BUCKETS, ROW, MEMBER, bucket, fnv1a, normName, hex } from "../../../apps/web/public/lib.js";
import { exportDir, EXPORT_VERSION } from "./index.js";

export const staticDir = () => process.env.STATIC_DIR ?? path.join("data", "static");
const TOP_N = 100, MAX_K = 8;
export const PASSES = 64;
/** max names per search file before a prefix is split further (bigger = fewer, larger files = fewer R2 uploads per week; env NAMES_LEAF_CAP) */
const LEAF_CAP = Number(process.env.NAMES_LEAF_CAP ?? 4000);
const gz = (o: unknown) => zlib.gzipSync(Buffer.from(JSON.stringify(o)), { level: 6 });
export const put = (file: string, o: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, gz(o)); };
const SHARD_COLS = `tag, ${ROW.slice(0, -1).join(", ")}, grp`;

/** Appends lines to PASSES temp files (a few MB buffered per file). */
export class Spool {
  private bufs: string[][] = Array.from({ length: PASSES }, () => []); private sizes = new Array(PASSES).fill(0); private fds: number[] = [];
  constructor(private dir: string, private name: string) { fs.mkdirSync(dir, { recursive: true }); for (let i = 0; i < PASSES; i++) this.fds.push(fs.openSync(path.join(dir, `${name}-${i}.jsonl`), "w")); }
  add(i: number, line: string) { this.bufs[i].push(line); this.sizes[i] += line.length; if (this.sizes[i] > 1 << 20) this.flush(i); }
  private flush(i: number) { if (this.bufs[i].length) fs.writeSync(this.fds[i], this.bufs[i].join("\n") + "\n"); this.bufs[i] = []; this.sizes[i] = 0; }
  close() { for (let i = 0; i < PASSES; i++) { this.flush(i); fs.closeSync(this.fds[i]); } }
  *lines(i: number) { const f = path.join(this.dir, `${this.name}-${i}.jsonl`); const txt = fs.readFileSync(f, "utf8"); for (const l of txt.split("\n")) if (l) yield JSON.parse(l); }
  remove() { for (let i = 0; i < PASSES; i++) fs.rmSync(path.join(this.dir, `${this.name}-${i}.jsonl`), { force: true }); }
}

const METRICS: { key: string; col: string; dir: 1 | -1; ok: (r: any) => boolean }[] = [
  { key: "stars", col: "avg_stars", dir: -1, ok: (r) => (r.flags & 1) === 1 && r.attacks >= 10 && r.avg_stars !== null },
  { key: "three", col: "three_star", dir: -1, ok: (r) => (r.flags & 1) === 1 && r.attacks >= 10 && r.three_star !== null },
  { key: "perf", col: "perf", dir: -1, ok: (r) => (r.flags & 1) === 1 && r.attacks >= 10 && r.perf !== null },
  { key: "def", col: "def_vs_exp", dir: 1, ok: (r) => (r.flags & 2) === 2 && r.defenses >= 5 && r.def_vs_exp !== null },
  { key: "trophies", col: "trophies", dir: -1, ok: (r) => r.trophies !== null },
];

export interface StaticSeason { id: number; date: string; ver: string; gver: string; quality: string; pctRostered: number; pctFinal: number; players: number; groups: number; rulesAllObserved: boolean | null; archived: boolean }

export async function buildSeasonStatic(root: string, season: number, force: boolean): Promise<StaticSeason> {
  const dir = exportDir();
  const shardPath = path.join(dir, `season-${season}.sqlite`);
  const sdb = new Database(shardPath, { readonly: true });
  const meta = Object.fromEntries((sdb.prepare("select k, v from meta").all() as any[]).map((x) => [x.k, x.v]));
  const core = new Database(path.join(dir, "core.sqlite"), { readonly: true });
  const srow = core.prepare("select * from seasons where season_id = ?").get(season) as any;
  const ver = crypto.createHash("sha1").update(`${meta.agg_done_at}|${meta.layers_done_at}|${EXPORT_VERSION}|${meta.built_at}`).digest("hex").slice(0, 8);
  // groups + season overview depend on the learned rules and cutoffs (core.sqlite), which can be refreshed without touching the shard: their own version
  const fp = core.prepare("select count(*) c, sum(coalesce(promote_n,0)) a, sum(coalesce(demote_n,0)) b, sum(coalesce(promote_line,0)) c1, sum(coalesce(demote_line,0)) d1, sum(coalesce(promote_next,0)) e1, sum(coalesce(demote_prev,0)) f1, sum(coalesce(promote_bubble,0)) g1, sum(coalesce(demote_bubble,0)) h1 from groups where season_id = ?").get(season);
  const rf = core.prepare("select group_concat(x, ';') x from (select tier || ':' || promote_n || '/' || promote_basis || '/' || demote_n || '/' || demote_basis || '/' || round(known_share, 3) x from rules where season_id = ? order by tier)").get(season);
  const gver = crypto.createHash("sha1").update(`${ver}|${JSON.stringify(fp)}|${JSON.stringify(rf)}`).digest("hex").slice(0, 8);
  const info: StaticSeason = { id: season, date: meta.date, ver, gver, quality: srow.quality, pctRostered: srow.pct_rostered, pctFinal: srow.pct_final_logs, players: Number(meta.players), groups: srow.groups, rulesAllObserved: srow.rules_all_observed === null ? null : !!srow.rules_all_observed, archived: !!srow.archived };
  const pDir = path.join(root, "p", `${season}-${ver}`), gDir = path.join(root, "g", `${season}-${gver}`), tFile = path.join(root, "t", `${season}-${gver}.json.gz`);
  const needP = force || !fs.existsSync(path.join(pDir, ".complete")), needG = force || !fs.existsSync(path.join(gDir, ".complete")) || !fs.existsSync(tFile);
  if (!needP && !needG) { sdb.close(); core.close(); log("static", `${meta.date}: up to date (players ${ver}, groups ${gver})`); return info; }
  const t0 = Date.now(), tmp = path.join(root, ".tmp", `${season}`); fs.rmSync(tmp, { recursive: true, force: true });
  const names = fs.existsSync(path.join(dir, "names.sqlite")) ? new Database(path.join(dir, "names.sqlite"), { readonly: true }) : null;
  const nameOf = names ? names.prepare("select name from names where tag = ?") : null;

  // pass 1: stream the shard once; spool players by bucket, group members by group bucket, and keep the top lists
  const pl = new Spool(tmp, "p"), gr = new Spool(tmp, "g");
  const tops = new Map<string, any[]>(); const top = (tier: number, m: string) => { const k = `${tier}|${m}`; let a = tops.get(k); if (!a) tops.set(k, (a = [])); return a; };
  const trim = (a: any[], dir: 1 | -1) => { a.sort((x, y) => dir * (x.v - y.v) || y.n - x.n); a.length = Math.min(a.length, TOP_N); };
  let n = 0;
  for (const r of sdb.prepare(`select ${SHARD_COLS} from p`).iterate() as Iterable<any>) {
    const row = ROW.map((k) => r[k]); // grp is last in ROW
    if (needP) pl.add(bucket(r.tag, BUCKETS.p) >> 6, JSON.stringify([r.tag, ...row]));  // 4096 buckets -> 64 temp files
    if (!needG) { if (++n % 1000000 === 0) log("static", `${meta.date}: read ${n.toLocaleString()} players`); continue; }
    gr.add(bucket(r.grp, BUCKETS.g) >> 3, JSON.stringify([r.grp, r.tier, ...MEMBER.map((k) => r[k])])); // 512 buckets -> 64 temp files
    for (const m of METRICS) if (m.ok(r)) { const a = top(r.tier, m.key); a.push({ t: r.tag, v: r[m.col], g: r.grp, n: m.key === "def" ? r.defenses : r.attacks ?? 0 }); if (a.length > TOP_N * 4) trim(a, m.dir); }
    if (++n % 1000000 === 0) log("static", `${meta.date}: read ${n.toLocaleString()} players`);
  }
  pl.close(); gr.close();

  // pass 2a: player buckets (4096 files, 64 temp files of 64 buckets each)
  const pTmp = pDir + ".tmp", gTmp = gDir + ".tmp"; fs.rmSync(pTmp, { recursive: true, force: true }); fs.rmSync(gTmp, { recursive: true, force: true }); fs.mkdirSync(pTmp, { recursive: true }); fs.mkdirSync(gTmp, { recursive: true });
  for (let i = 0; needP && i < PASSES; i++) {
    const bk = new Map<number, Record<string, unknown[]>>();
    for (const l of pl.lines(i)) { const b = bucket(l[0], BUCKETS.p); (bk.get(b) ?? bk.set(b, {}).get(b)!)[l[0]] = l.slice(1); }
    for (const [b, o] of bk) fs.writeFileSync(path.join(pTmp, `${b}.json.gz`), gz(o));
  }
  // pass 2b: group files, header from core.groups
  const hdr = new Map<string, any>();
  for (const g of core.prepare("select * from groups where season_id = ?").iterate(season) as Iterable<any>)
    hdr.set(g.grp, { t: g.tier, n: g.n, at: g.avg_trophies, sd: g.stddev, t10: g.top10_share, dz: g.difficulty_z, b: g.basis, gd: g.group_of_death, pn: g.promote_n, dn: g.demote_n, pl: g.promote_line, px: g.promote_next, pg: g.promote_gap, pt: g.promote_tied, pb: g.promote_bubble, dl: g.demote_line, dp: g.demote_prev, dg: g.demote_gap, dt: g.demote_tied, db: g.demote_bubble });
  let groupsWritten = 0;
  for (let i = 0; needG && i < PASSES; i++) {
    const files = new Map<number, Record<string, any>>(); const byGrp = new Map<string, { tier: number; m: unknown[][] }>();
    for (const l of gr.lines(i)) { const g = l[0] as string; let e = byGrp.get(g); if (!e) byGrp.set(g, (e = { tier: l[1], m: [] })); e.m.push(l.slice(2)); }
    for (const [g, e] of byGrp) { e.m.sort((a: any, b: any) => a[0] - b[0]); const b = bucket(g, BUCKETS.g); (files.get(b) ?? files.set(b, {}).get(b)!)[g] = { ...(hdr.get(g) ?? { t: e.tier }), m: e.m }; groupsWritten++; }
    for (const [b, o] of files) fs.writeFileSync(path.join(gTmp, `${b}.json.gz`), gz(o));
  }
  pl.remove(); gr.remove(); fs.rmSync(tmp, { recursive: true, force: true });

  // season overview
  const tiers: Record<string, any> = {};
  for (const t of sdb.prepare("select * from tier_summary").all() as any[]) tiers[t.tier] = { summary: t, top: {}, rule: null };
  for (const r of core.prepare("select * from rules where season_id = ?").all(season) as any[]) if (tiers[r.tier]) tiers[r.tier].rule = r;
  for (const [k, a] of tops) { const [tier, mk] = k.split("|"); const m = METRICS.find((x) => x.key === mk)!; trim(a, m.dir);
    if (tiers[tier]) tiers[tier].top[mk] = a.map((e) => [e.t, e.v, nameOf ? ((nameOf.get(e.t) as any)?.name ?? null) : null, e.g]); }
  if (needG) { put(tFile + ".tmp", { season: info, tiers, outcomes: core.prepare("select * from rank_outcomes").all() }); fs.renameSync(tFile + ".tmp", tFile); }
  if (needP) { fs.writeFileSync(path.join(pTmp, ".complete"), ""); fs.rmSync(pDir, { recursive: true, force: true }); fs.renameSync(pTmp, pDir); } else fs.rmSync(pTmp, { recursive: true, force: true });
  if (needG) { fs.writeFileSync(path.join(gTmp, ".complete"), ""); fs.rmSync(gDir, { recursive: true, force: true }); fs.renameSync(gTmp, gDir); } else fs.rmSync(gTmp, { recursive: true, force: true });
  sdb.close(); core.close(); names?.close();
  log("static", `${meta.date}: ${n.toLocaleString()} players, ${groupsWritten.toLocaleString()} groups in ${Math.round((Date.now() - t0) / 1000)}s (players ${needP ? "rebuilt" : "kept"} ${ver}, groups ${needG ? "rebuilt" : "kept"} ${gver})`);
  return info;
}

/** n/<nver>/ (tag -> name) and s/<nver>/ (prefix search). Returns the version string. */
export function buildNamesStatic(root: string, force: boolean, prevVer?: string): { ver: string; players: number } {
  const db = new Database(path.join(exportDir(), "names.sqlite"), { readonly: true });
  const total = (db.prepare("select count(*) c from names").get() as any).c as number;
  const st = fs.statSync(path.join(exportDir(), "names.sqlite"));
  const ver = "n" + crypto.createHash("sha1").update(`${st.size}|${st.mtimeMs}|${total}|${LEAF_CAP}`).digest("hex").slice(0, 8);
  if (!force && prevVer === ver && fs.existsSync(path.join(root, "n", ver, ".complete"))) { db.close(); return { ver, players: total }; }
  const t0 = Date.now(), all = () => db.prepare("select tag, name, clan_tag, last_season from names").iterate() as Iterable<any>;
  const key = (nn: string, k: number) => Array.from(nn).slice(0, k).join("");
  // 1) which prefixes need splitting (more than LEAF_CAP names), level by level
  const split = new Set<string>();
  for (let k = 1; k < MAX_K; k++) {
    const cnt = new Map<string, number>();
    for (const r of all()) { const nn = normName(r.name); if (!nn) continue; if (k > 1 && !split.has(key(nn, k - 1))) continue; const kk = key(nn, k); cnt.set(kk, (cnt.get(kk) ?? 0) + 1); }
    let any = false; for (const [kk, c] of cnt) if (c > LEAF_CAP) { split.add(kk); any = true; } if (!any) break;
  }
  const leafOf = (nn: string) => { const chars = Array.from(nn); for (let k = 1; k <= MAX_K; k++) { const kk = chars.slice(0, k).join(""); if (!split.has(kk) || chars.length <= k || k === MAX_K) return kk; } return nn; };
  // 2) spool by tag bucket and by leaf, 3) write
  const tmp = path.join(root, ".tmp", "names"); fs.rmSync(tmp, { recursive: true, force: true });
  const sn = new Spool(tmp, "n"), ss = new Spool(tmp, "s");
  for (const r of all()) { const nn = normName(r.name); sn.add(bucket(r.tag, BUCKETS.n) >> 6, JSON.stringify([r.tag, r.name, r.clan_tag, r.last_season])); if (nn) ss.add(fnv1a(leafOf(nn)) % PASSES, JSON.stringify([leafOf(nn), r.name, r.tag, r.clan_tag, r.last_season])); }
  sn.close(); ss.close();
  const nDir = path.join(root, "n", ver + ".tmp"), sDir = path.join(root, "s", ver + ".tmp"); fs.rmSync(nDir, { recursive: true, force: true }); fs.rmSync(sDir, { recursive: true, force: true }); fs.mkdirSync(nDir, { recursive: true }); fs.mkdirSync(sDir, { recursive: true });
  const leaves: string[] = [];
  for (let i = 0; i < PASSES; i++) {
    const bk = new Map<number, Record<string, unknown[]>>();
    for (const l of sn.lines(i)) { const b = bucket(l[0], BUCKETS.n); (bk.get(b) ?? bk.set(b, {}).get(b)!)[l[0]] = [l[1], l[2], l[3]]; }
    for (const [b, o] of bk) fs.writeFileSync(path.join(nDir, `${b}.json.gz`), gz(o));
    const lf = new Map<string, unknown[][]>();
    for (const l of ss.lines(i)) (lf.get(l[0]) ?? lf.set(l[0], []).get(l[0])!).push([l[1], l[2], l[3], l[4]]);
    for (const [k, es] of lf) { es.sort((a: any, b: any) => b[3] - a[3] || String(a[0]).localeCompare(String(b[0]))); if (es.length > LEAF_CAP * 2) es.length = LEAF_CAP * 2; fs.writeFileSync(path.join(sDir, `${hex(k)}.json.gz`), gz(es)); leaves.push(k); }
  }
  put(path.join(sDir, "index.json.gz"), leaves.sort());
  sn.remove(); ss.remove(); fs.rmSync(tmp, { recursive: true, force: true }); db.close();
  fs.writeFileSync(path.join(nDir, ".complete"), "");
  for (const [d, t] of [[path.join(root, "n", ver), nDir], [path.join(root, "s", ver), sDir]]) { fs.rmSync(d, { recursive: true, force: true }); fs.renameSync(t, d); }
  log("static", `names: ${total.toLocaleString()} players, ${leaves.length.toLocaleString()} search leaves, ${Math.round((Date.now() - t0) / 1000)}s (${ver})`);
  return { ver, players: total };
}

export async function runStatic(o: { season?: number; force?: boolean; skipNames?: boolean } = {}) {
  const root = staticDir(); fs.mkdirSync(root, { recursive: true });
  const core = new Database(path.join(exportDir(), "core.sqlite"), { readonly: true });
  const ids = (core.prepare("select season_id from seasons order by season_id desc").all() as any[]).map((x) => x.season_id as number); core.close();
  let prev: any = null; try { prev = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")); } catch { /* first run */ }
  const seasons: StaticSeason[] = [];
  for (const id of ids) { if (!fs.existsSync(path.join(exportDir(), `season-${id}.sqlite`))) continue; seasons.push(await buildSeasonStatic(root, id, !!o.force && (!o.season || o.season === id))); }
  const names = o.skipNames && prev?.names ? (log("static", `names: skipped, keeping ${prev.names.ver}`), prev.names) : buildNamesStatic(root, !!o.force, prev?.names?.ver);
  let history: { id: number; ver: string }[] = []; try { history = JSON.parse(fs.readFileSync(path.join(root, "history.json"), "utf8")); } catch { /* export:history not run */ }
  history = history.filter((h) => !seasons.some((s) => s.id === h.id)); // a fully exported season wins
  let race: { id: number; ver: string }[] = []; try { race = JSON.parse(fs.readFileSync(path.join(root, "race.json"), "utf8")); } catch { /* export:race not run */ }
  let hours: { id: number; ver: string }[] = []; try { hours = JSON.parse(fs.readFileSync(path.join(root, "hours.json"), "utf8")); } catch { /* export:hours not run */ }
  let clans: { id: number; ver: string }[] = []; try { clans = JSON.parse(fs.readFileSync(path.join(root, "clans.json"), "utf8")); } catch { /* export:clans not run */ }
  const manifest = { version: 1, clans, hours, race, builtAt: new Date().toISOString(), buckets: BUCKETS, names, seasons, history };
  fs.writeFileSync(path.join(root, "manifest.json.tmp"), JSON.stringify(manifest)); fs.renameSync(path.join(root, "manifest.json.tmp"), path.join(root, "manifest.json"));
  // prune versions that are no longer referenced
  const keep = new Set([...seasons.flatMap((s) => [`p/${s.id}-${s.ver}`, `g/${s.id}-${s.gver}`, `t/${s.id}-${s.gver}.json.gz`]), ...history.map((h) => `p/${h.id}-${h.ver}`), ...race.map((r) => `r/${r.id}-${r.ver}`), ...hours.map((h) => `h/${h.id}-${h.ver}`), ...clans.map((c) => `c/${c.id}-${c.ver}`), `n/${names.ver}`, `s/${names.ver}`]);
  for (const top of ["p", "g", "t", "n", "s", "r", "h", "c"]) for (const e of fs.existsSync(path.join(root, top)) ? fs.readdirSync(path.join(root, top)) : []) if (!keep.has(`${top}/${e}`)) { fs.rmSync(path.join(root, top, e), { recursive: true, force: true }); log("static", `pruned ${top}/${e}`); }
  const du = (d: string): number => fs.readdirSync(d, { withFileTypes: true }).reduce((a, e) => a + (e.isDirectory() ? du(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
  log("static", `done: ${seasons.length} seasons, ${(du(root) / 2 ** 30).toFixed(2)} GB in ${root}`);
  return manifest;
}
