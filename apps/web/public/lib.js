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

// per-group battle lists (trophy race, rivals)
export const RACE_BUCKETS = 4096;
/** rows: [minute, attacker, defender, stars, destruction, attackerGain, defenderGain] */
export function packBattles(rows) {
  rows.sort((a, b) => a[0] - b[0]);
  const o = { m: [], t: [], a: [], d: [], s: [], p: [], g: [], x: {} }, ix = new Map();
  const id = (tag) => { let i = ix.get(tag); if (i === undefined) { i = o.m.push(tag) - 1; ix.set(tag, i); } return i; };
  let last = 0;
  rows.forEach(([min, a, d, s, p, ag, dg], i) => {
    o.t.push(min - last); last = min; o.a.push(id(a)); o.d.push(id(d)); o.s.push(s); o.p.push(p); o.g.push(ag);
    if (dg !== (ag === null ? null : 40 - ag)) o.x[i] = dg; // the defender normally gets 40 minus the attacker's gain
  });
  return o;
}
export function unpackBattles(o) {
  let min = 0;
  return o.t.map((dt, i) => ({ min: (min += dt), a: o.m[o.a[i]], d: o.m[o.d[i]], stars: o.s[i], dest: o.p[i], ag: o.g[i], dg: i in o.x ? o.x[i] : o.g[i] === null ? null : 40 - o.g[i] }));
}
/** tag -> [[minute, trophies], ...] */
export function raceSeries(battles) {
  const out = new Map();
  const add = (tag, min, v) => { const a = out.get(tag) ?? out.set(tag, [[0, 0]]).get(tag); a.push([min, a[a.length - 1][1] + (v ?? 0)]); };
  for (const b of battles) { add(b.a, b.min, b.ag); add(b.d, b.min, b.dg); }
  return out;
}
export async function getBattles(base, m, seasonId, grp) {
  const r = (m.race ?? []).find((x) => x.id === Number(seasonId)); if (!r) return null;
  const f = await getJson(base, `r/${r.id}-${r.ver}/${bucket(grp, RACE_BUCKETS)}.json.gz`, { optional: true });
  return f?.[grp] ? unpackBattles(f[grp]) : null;
}
/** Opponents met head to head across the seasons that have battle lists. */
export async function getRivals(base, m, tag, seasons) {
  const rivals = new Map();
  await Promise.all(seasons.filter((s) => s.grp).map(async (s) => {
    for (const b of (await getBattles(base, m, s.season, s.grp)) ?? []) {
      if (b.a !== tag && b.d !== tag) continue;
      const mine = b.a === tag, other = mine ? b.d : b.a;
      const r = rivals.get(other) ?? rivals.set(other, { tag: other, seasons: new Set(), attacks: 0, starsFor: 0, defenses: 0, starsAgainst: 0 }).get(other);
      r.seasons.add(s.season);
      if (mine) { r.attacks++; r.starsFor += b.stars; } else { r.defenses++; r.starsAgainst += b.stars; }
    }
  }));
  return [...rivals.values()].map((r) => ({ ...r, seasons: r.seasons.size })).sort((a, b) => b.seasons - a.seasons || b.attacks + b.defenses - (a.attacks + a.defenses)).slice(0, 15);
}

/** A player's attacks per UTC hour, summed over the seasons that have hourly data. */
export async function getHours(base, m, tag) {
  const total = new Array(24).fill(0); let seasons = 0;
  await Promise.all((m.hours ?? []).map(async (h) => {
    const f = await getJson(base, `h/${h.id}-${h.ver}/${bucket(tag, BUCKETS.p)}.json.gz`, { optional: true });
    if (f?.[tag]) { seasons++; f[tag].forEach((n, i) => (total[i] += n)); }
  }));
  return { total, seasons };
}

/** A clan's tracked players in one season (newest by default). */
export async function getClan(base, m, tag, seasonId) {
  const seasons = m.clans ?? [], s = seasons.find((x) => x.id === Number(seasonId)) ?? seasons[seasons.length - 1];
  if (!s) return null;
  const f = await getJson(base, `c/${s.id}-${s.ver}/${bucket(tag, BUCKETS.p)}.json.gz`, { optional: true });
  const [name, rows] = f?.[tag] ?? [null, []];
  const members = rows.map(([t, n, tier, trophies, grp, wins]) => ({ tag: t, name: n, tier, trophies, grp, wins })).sort((a, b) => b.tier - a.tier || b.trophies - a.trophies);
  return { tag, name, season: s, seasons, members };
}
