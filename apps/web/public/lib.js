// Shared by the static builder (Node) and the website (browser). Pure functions + fetch helpers, no dependencies.
export const BUCKETS = { p: 4096, g: 512, n: 4096 };
export const WEEK = 604800;
// shard row layout in p/<season>/<bucket>.json.gz: { "<tag>": [ ...ROW ] }  (scaled integers, see docs/static.md)
export const ROW = ["tier", "rank", "trophies", "attacks", "avg_stars", "three_star", "hundred", "near_miss", "exp_stars", "perf", "defenses", "def_hold", "def_conceded", "def_vs_exp", "opp_trophies", "sos_delta", "sos_z", "pct_three", "pct_stars", "pct_perf", "pct_def", "pct_trophies", "flags", "grp"];
// history-only seasons: { "<tag>": [ ...HIST ] }
export const HIST = ["tier", "rank", "trophies", "attack_wins", "attack_losses", "defense_wins", "defense_losses", "defense_stars"];
export const unhist = (a) => { const o = {}; HIST.forEach((k, i) => (o[k] = a[i])); o.attacks = o.attack_wins === null && o.attack_losses === null ? null : (o.attack_wins ?? 0) + (o.attack_losses ?? 0); return o; };
export const MEMBER = ["rank", "tag", "trophies", "avg_stars", "three_star", "perf", "pct_trophies", "flags"];

export function fnv1a(s) { let h = 0x811c9dc5; const b = new TextEncoder().encode(s); for (let i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 0x01000193) >>> 0; } return h >>> 0; }
export const bucket = (key, n) => fnv1a(key) % n;
export const normName = (s) => String(s ?? "").normalize("NFKC").toLowerCase().trim();
export const hex = (s) => [...new TextEncoder().encode(s)].map((x) => x.toString(16).padStart(2, "0")).join("");
export const cleanTag = (t) => { t = String(t).trim().toUpperCase().replace(/O/g, "0"); return t.startsWith("#") ? t : "#" + t; };
export const tierName = (t) => ({ 26: "Titan I", 27: "Titan II", 28: "Titan III", 29: "Champion I", 30: "Champion II", 31: "Champion III", 32: "Electro", 33: "Electro II" })[t] ?? `Tier ${t}`; // display names are a guess: edit here
export const unrow = (a) => { const o = {}; ROW.forEach((k, i) => (o[k] = a[i])); return o; };
export const scaled = { avg_stars: 100, exp_stars: 100, def_conceded: 100, sos_z: 100, three_star: 1000, hundred: 1000, near_miss: 1000, perf: 1000, def_hold: 1000, def_vs_exp: 1000 };
export const real = (o, k) => (o[k] === null || o[k] === undefined ? null : o[k] / (scaled[k] ?? 1));

async function gunzip(u8) { const ds = new DecompressionStream("gzip"); return new Response(new Blob([u8]).stream().pipeThrough(ds)).text(); }
export async function getJson(base, path, { optional = false } = {}) {
  const r = await fetch(`${base}/${path}`);
  if (!r.ok) { if (optional && r.status === 404) return null; throw new Error(`${r.status} ${path}`); }
  const u8 = new Uint8Array(await r.arrayBuffer());
  return JSON.parse(u8[0] === 0x1f && u8[1] === 0x8b ? await gunzip(u8) : new TextDecoder().decode(u8)); // servers that send Content-Encoding: gzip are already decoded by fetch
}
export const loadManifest = (base) => getJson(base, "manifest.json");

/** One player: names bucket + one bucket per season, all in parallel. Returns { tag, name, clan, last, seasons: [{season, date, quality, ...row}] } oldest first. */
export async function getPlayer(base, m, tagIn) {
  const tag = cleanTag(tagIn);
  const nm = (await getJson(base, `n/${m.names.ver}/${bucket(tag, BUCKETS.n)}.json.gz`, { optional: true }))?.[tag] ?? null;
  const seasons = await Promise.all([...m.seasons, ...(m.history ?? []).map((h) => ({ ...h, quality: "history" }))].map(async (s) => {
    const b = await getJson(base, `p/${s.id}-${s.ver}/${bucket(tag, BUCKETS.p)}.json.gz`, { optional: true });
    return b?.[tag] ? { season: s.id, date: s.date, quality: s.quality, ...(s.quality === "history" ? unhist(b[tag]) : unrow(b[tag])) } : null;
  }));
  return { tag, name: nm?.[0] ?? null, clan: nm?.[1] ?? null, last: nm?.[2] ?? null, seasons: seasons.filter(Boolean).sort((a, b) => a.season - b.season) };
}
export async function getGroup(base, m, seasonId, grp) {
  const s = m.seasons.find((x) => x.id === Number(seasonId)); if (!s) return null;
  const b = await getJson(base, `g/${s.id}-${s.gver ?? s.ver}/${bucket(grp, BUCKETS.g)}.json.gz`, { optional: true });
  const g = b?.[grp]; if (!g) return null;
  return { season: s, grp, ...g, members: g.m.map((a) => Object.fromEntries(MEMBER.map((k, i) => [k, a[i]]))) };
}
export const getSeasonOverview = (base, m, id) => { const s = m.seasons.find((x) => x.id === Number(id)); return s ? getJson(base, `t/${s.id}-${s.gver ?? s.ver}.json.gz`) : null; };

/** Name search by prefix (case-insensitive). Returns up to `limit` { name, tag, clan, last }. */
export async function searchNames(base, m, q, limit = 50) {
  const k = normName(q); if (k.length < 2) return [];
  const idx = await (searchNames._idx ??= getJson(base, `s/${m.names.ver}/index.json.gz`));
  const leaves = idx.filter((l) => l.startsWith(k) || k.startsWith(l)).slice(0, 30);
  const files = await Promise.all(leaves.map((l) => getJson(base, `s/${m.names.ver}/${hex(l)}.json.gz`, { optional: true })));
  const out = []; const seen = new Set();
  for (const f of files) for (const e of f ?? []) if (normName(e[0]).startsWith(k) && !seen.has(e[1])) { seen.add(e[1]); out.push({ name: e[0], tag: e[1], clan: e[2], last: e[3] }); }
  return out.sort((a, b) => b.last - a.last || a.name.localeCompare(b.name)).slice(0, limit);
}
