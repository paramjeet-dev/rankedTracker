// Pure view functions: data -> HTML string (testable in Node, no DOM access).
import { tierName, unrow, real } from "./lib.js";

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const dash = "–";
const num = (x, d = 0) => (x === null || x === undefined ? dash : Number(x).toFixed(d));
const pct = (x) => (x === null || x === undefined ? dash : `${(x / 10).toFixed(1)}%`);            // value x1000
const signed = (x, d = 2) => (x === null || x === undefined ? dash : `${x > 0 ? "+" : ""}${Number(x).toFixed(d)}`);
const pctile = (x) => (x === null || x === undefined ? dash : `${x}`);
const link = {
  player: (tag, text) => `<a href="#/player/${encodeURIComponent(tag)}">${esc(text ?? tag)}</a>`,
  group: (season, grp, text) => `<a href="#/group/${season}/${encodeURIComponent(grp)}">${esc(text ?? grp)}</a>`,
  season: (id, text) => `<a href="#/season/${id}">${esc(text ?? id)}</a>`,
};
const badge = (q) => `<span class="badge q-${esc(q)}" title="${{ full: "Complete data", good: "Mostly complete", partial: "Partial data: numbers are from an incomplete sample of groups", history: "Final standing only: no battle statistics for this season" }[q] ?? ""}">${esc(q)}</span>`;
const dataLine = (s) => `${badge(s.quality)} <span class="muted">${num(s.pctRostered ?? s.pct_rostered, 0)}% of groups, ${num(s.pctFinal ?? s.pct_final_logs, 0)}% of logs</span>`;

export function renderHome(m) {
  return `<h1>Ranked battles tracker</h1>
  <p class="muted">Search a player tag (#ABC123) or the start of a name. Data covers Titan I to Electro II, season by season.</p>
  <h2>Seasons</h2>
  <table><thead><tr><th>Season</th><th>Data</th><th class="r">Players</th><th class="r">Groups</th></tr></thead><tbody>
  ${m.seasons.map((s) => `<tr><td>${link.season(s.id, s.date)}</td><td>${dataLine(s)}</td><td class="r">${s.players.toLocaleString()}</td><td class="r">${s.groups.toLocaleString()}</td></tr>`).join("")}
  </tbody></table><p class="muted">Updated ${esc(m.builtAt?.slice(0, 16).replace("T", " "))} UTC</p>`;
}

export function renderSearchResults(list, q) {
  if (!list.length) return `<p class="muted">No players found starting with “${esc(q)}”. Name search matches the start of a name; try a tag instead.</p>`;
  return `<table><thead><tr><th>Name</th><th>Tag</th><th>Clan</th></tr></thead><tbody>${list.map((x) => `<tr><td>${link.player(x.tag, x.name)}</td><td>${esc(x.tag)}</td><td>${x.clan ? `<a href="#/clan/${encodeURIComponent(x.clan)}">${esc(x.clan)}</a>` : ""}</td></tr>`).join("")}</tbody></table>`;
}

function ladderSvg(rows) {
  if (rows.length < 2) return "";
  const W = 560, H = 120, pad = 24, lo = 26, hi = 33, x = (i) => pad + (i * (W - 2 * pad)) / (rows.length - 1), y = (t) => H - pad - ((t - lo) * (H - 2 * pad)) / (hi - lo);
  const pts = rows.map((r, i) => `${x(i).toFixed(1)},${y(r.tier).toFixed(1)}`).join(" ");
  return `<svg viewBox="0 0 ${W} ${H}" class="ladder" role="img" aria-label="Tier by season"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="2"/>
  ${rows.map((r, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(r.tier).toFixed(1)}" r="3.5"><title>${esc(r.date)}: ${esc(tierName(r.tier))}, rank ${r.rank}</title></circle>`).join("")}
  <text x="2" y="${y(33) + 4}" class="axis">${esc(tierName(33))}</text><text x="2" y="${y(26) + 4}" class="axis">${esc(tierName(26))}</text></svg>`;
}

export function renderPlayer(p) {
  if (!p.seasons.length && !p.name) return `<h1>${esc(p.tag)}</h1><p class="muted">No ranked data found for this tag. It may not have played in a tracked tier (Titan I to Electro II) in the seasons we cover.</p>`;
  const rows = p.seasons.slice().reverse();
  const move = (r, i, all) => { const prev = all[i + 1]; if (!prev || r.season - prev.season !== 604800) return ""; return r.tier > prev.tier ? `<span class="up" title="Promoted from ${esc(tierName(prev.tier))}">▲</span>` : r.tier < prev.tier ? `<span class="down" title="Demoted from ${esc(tierName(prev.tier))}">▼</span>` : ""; };
  return `<h1>${esc(p.name ?? p.tag)} <span class="muted">${esc(p.tag)}</span></h1>
  <p class="muted">${p.clan ? `Clan <a href="#/clan/${encodeURIComponent(p.clan)}">${esc(p.clan)}</a> · ` : ""}${p.seasons.length} tracked season${p.seasons.length === 1 ? "" : "s"}</p>
  ${ladderSvg(p.seasons)}
  <div class="scroll"><table><thead><tr><th>Season</th><th>Tier</th><th class="r">Rank</th><th class="r">Trophies</th><th class="r">Attacks</th><th class="r">Avg ★</th><th class="r">3★</th><th class="r">vs expected</th><th class="r">Pctile ★</th><th class="r">Hold</th><th class="r">Def pctile</th><th class="r">Schedule</th></tr></thead><tbody>
  ${rows.map((r, i, all) => `<tr><td>${r.quality === "history" ? esc(r.date) : link.season(r.season, r.date)} ${badge(r.quality)}</td><td>${esc(tierName(r.tier))} ${move(r, i, all)}</td><td class="r">${r.grp ? link.group(r.season, r.grp, `#${r.rank}`) : `#${num(r.rank)}`}</td><td class="r">${num(r.trophies)}</td><td class="r">${num(r.attacks)}</td>
  <td class="r">${num(real(r, "avg_stars"), 2)}</td><td class="r">${pct(r.three_star)}</td><td class="r">${signed(real(r, "perf"), 3)}</td><td class="r">${pctile(r.pct_stars)}</td><td class="r">${pct(r.def_hold)}</td><td class="r">${pctile(r.pct_def)}</td><td class="r" title="Average opponent trophies minus what random opponents would average">${signed(r.sos_delta, 0)}</td></tr>`).join("")}
  </tbody></table></div>
  <p class="muted small">Rank is the final place in the group of 100. “vs expected” is stars per attack above or below what the trophy gap predicts. Percentiles compare with players of the same tier and season (attack figures need 10+ attacks with complete logs). Schedule: positive means tougher opponents than a random draw. “history” seasons have the final standing only.</p>`;
}

export function renderGroup(g, names = {}) {
  if (!g) return `<h1>Group not found</h1><p class="muted">This group is not in the data for that season.</p>`;
  const n = g.members.length, pn = g.pn ?? 0, dn = g.dn ?? 0;
  const zone = (r) => (r <= pn ? "promote" : r > n - dn ? "demote" : "");
  const promoLine = pn > 0 && g.pl !== undefined && g.pl !== null
    ? `Promotion line: <b>${num(g.pl)}</b> trophies for place ${pn} (next player ${num(g.px)}${g.pt ? ", tied: decided by average stars" : `, gap ${num(g.pg)}`}). ${g.pb ?? 0} players within 40 trophies.` : `Promotion line: not determined for this tier and season.`;
  const demoLine = dn > 0 && g.dl !== undefined && g.dl !== null
    ? `Demotion line: <b>${num(g.dl)}</b> trophies for place ${n - dn + 1} (last safe ${num(g.dp)}${g.dt ? ", tied" : `, gap ${num(g.dg)}`}). ${g.db ?? 0} players within 40 trophies.` : `Demotion line: not determined for this tier and season.`;
  const line = `<p>${promoLine}<br>${demoLine}</p>`;
  return `<h1>Group ${esc(g.grp)}</h1>
  <p>${esc(tierName(g.t))} · ${link.season(g.season.id, g.season.date)} ${badge(g.season.quality)} ${g.gd ? '<span class="badge q-partial" title="Unusually strong group">group of death</span>' : ""}</p>
  <p class="muted">Average trophies ${num(g.at, 0)}, spread ${num(g.sd, 0)}, top-heavy share ${g.t10 === null || g.t10 === undefined ? dash : (100 * g.t10).toFixed(0) + "%"}, difficulty ${signed(g.dz)}${g.b ? ` (${esc(g.b)})` : ""}</p>
  ${line}
  <div class="scroll"><table><thead><tr><th class="r">#</th><th>Player</th><th class="r">Trophies</th><th class="r">Avg ★</th><th class="r">3★</th><th class="r">vs expected</th><th class="r">Tier pctile</th></tr></thead><tbody>
  ${g.members.map((x) => `<tr class="${zone(x.rank)}"><td class="r">${x.rank}</td><td>${link.player(x.tag, names[x.tag] ?? x.tag)}</td><td class="r">${num(x.trophies)}</td><td class="r">${num(x.avg_stars === null ? null : x.avg_stars / 100, 2)}</td><td class="r">${pct(x.three_star)}</td><td class="r">${signed(x.perf === null ? null : x.perf / 1000, 3)}</td><td class="r">${pctile(x.pct_trophies)}</td></tr>`).join("")}
  </tbody></table></div>
  <p class="muted small">Green rows promote, red rows are demoted. The lines come from the rule observed in the data for this tier and season (${pn || "unknown"} promoted, ${dn || "unknown"} demoted).</p>`;
}

const METRICS = { stars: ["Average stars", (v) => num(v / 100, 2)], three: ["3-star rate", pct], perf: ["Stars vs expected", (v) => signed(v / 1000, 3)], def: ["Best defense (stars conceded vs expected)", (v) => signed(v / 1000, 3)], trophies: ["Trophies", (v) => num(v)] };
export const METRIC_KEYS = Object.keys(METRICS);

export function renderSeason(ov, state = {}) {
  const tier = state.tier ?? Object.keys(ov.tiers)[0], metric = state.metric ?? "stars", t = ov.tiers[tier];
  const s = ov.season;
  const rows = (t?.top?.[metric] ?? []).map((e, i) => `<tr><td class="r">${i + 1}</td><td>${link.player(e[0], e[2] ?? e[0])}</td><td class="r">${METRICS[metric][1](e[1])}</td><td>${link.group(s.id, e[3])}</td></tr>`).join("");
  const r = t?.rule, sm = t?.summary;
  return `<h1>Season ${esc(s.date)} ${badge(s.quality)}</h1>
  <p class="muted">${s.players.toLocaleString()} players in ${s.groups.toLocaleString()} groups · ${num(s.pctRostered, 0)}% of groups, ${num(s.pctFinal, 0)}% of logs${s.quality === "partial" ? " · <b>partial season</b>: figures come from an incomplete sample" : ""}</p>
  <div class="tabs">${Object.keys(ov.tiers).map((k) => `<a class="tab ${k === String(tier) ? "on" : ""}" href="#/season/${s.id}?tier=${k}&metric=${metric}">${esc(tierName(Number(k)))}</a>`).join("")}</div>
  ${sm ? `<p class="muted">${sm.players.toLocaleString()} players · average ${num(sm.avg_stars, 2)} stars per attack, 3-star rate ${num(100 * sm.three_star, 1)}%${r ? ` · promoted per 100: <b>${r.promote_n || "not determined"}</b> (${esc(r.promote_basis)}), demoted: <b>${r.demote_n || "not determined"}</b> (${esc(r.demote_basis)})` : ""}</p>` : ""}
  <div class="tabs">${METRIC_KEYS.map((k) => `<a class="tab ${k === metric ? "on" : ""}" href="#/season/${s.id}?tier=${tier}&metric=${k}">${esc(METRICS[k][0])}</a>`).join("")}</div>
  <table><thead><tr><th class="r">#</th><th>Player</th><th class="r">${esc(METRICS[metric][0])}</th><th>Group</th></tr></thead><tbody>${rows || `<tr><td colspan="4" class="muted">No qualifying players.</td></tr>`}</tbody></table>
  <p class="muted small">Lists need 10+ attacks (5+ defenses for defense) with complete logs. “inferred” rules were read from where players vanish from the tracked tiers; “unknown” means the data does not show a clear rule, so no line is drawn.</p>`;
}

export const renderAbout = () => `<h1>About</h1>
<p>Ranked battle history for Clash of Clans, collected from the official API, which only keeps the last few seasons. We store every season group and battle, then compute stars against what the trophy gap predicts, defense, strength of schedule, percentiles inside a tier, and where each group’s promotion and demotion lines fell.</p>
<p><b>Coverage:</b> “full” seasons have every group and every log. “partial” seasons were only collected for part of the groups before the API stopped serving them; treat their numbers as a sample.</p>
<p><b>Rules:</b> promotion and demotion counts are learned from what actually happened to players, not assumed.</p>
<p class="muted small">This content is not affiliated with, endorsed, sponsored, or specifically approved by Supercell and Supercell is not responsible for it. For more information see Supercell’s Fan Content Policy: www.supercell.com/fan-content-policy</p>`;

/** Trophy race: the group's top 5 plus one highlighted player, with the promotion line. */
export function renderRace(g, series, names = {}, pick) {
  const top = g.members.slice(0, 5).map((x) => x.tag), tags = pick && !top.includes(pick) ? [...top, pick] : top;
  const W = 600, H = 300, L = 34, B = 18, WEEKMIN = 10080;
  const max = Math.max(1, g.pl ?? 0, ...g.members.map((x) => x.trophies ?? 0));
  const x = (min) => (L + (Math.min(min, WEEKMIN) * (W - L - 6)) / WEEKMIN).toFixed(1), y = (v) => (H - B - (v * (H - B - 8)) / max).toFixed(1);
  const colors = ["#6cb6ff", "#3fb950", "#d29922", "#a371f7", "#db61a2", "#f85149"];
  const lines = tags.map((t, i) => {
    const pts = series.get(t) ?? [[0, 0]], final = g.members.find((m) => m.tag === t)?.trophies, last = pts[pts.length - 1][1];
    const bonus = final > last ? `<line x1="${x(pts[pts.length - 1][0])}" y1="${y(last)}" x2="${x(WEEKMIN)}" y2="${y(final)}" stroke="${colors[i]}" stroke-dasharray="3 3"/>` : "";
    return `<polyline fill="none" stroke="${colors[i]}" stroke-width="${t === pick ? 3 : 1.5}" points="${pts.map(([m, v]) => `${x(m)},${y(v)}`).join(" ")}"/>${bonus}`;
  }).join("");
  const promo = g.pn > 0 && g.pl != null ? `<line x1="${L}" x2="${W - 6}" y1="${y(g.pl)}" y2="${y(g.pl)}" stroke="currentColor" stroke-dasharray="6 4"/>` : "";
  const axis = [0, Math.round(max / 2), max].map((v) => `<text x="2" y="${y(v)}" font-size="10" fill="currentColor">${v}</text>`).join("") + [1, 2, 3, 4, 5, 6, 7].map((d) => `<text x="${x((d - 0.5) * 1440)}" y="${H - 4}" font-size="10" text-anchor="middle" fill="currentColor">Day ${d}</text>`).join("");
  return `<h2>Trophy race</h2><svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto" role="img" aria-label="Trophies over the season">${axis}${promo}${lines}</svg>
  <p class="small">${tags.map((t, i) => `<span style="color:${colors[i]}">● ${esc(names[t] ?? t)}</span>`).join(" &nbsp; ")}</p>
  <p><label>Highlight <select id="pick"><option value="">top 5 only</option>${g.members.map((m) => `<option value="${esc(m.tag)}" ${m.tag === pick ? "selected" : ""}>#${m.rank} ${esc(names[m.tag] ?? m.tag)}</option>`).join("")}</select></label></p>
  <p class="muted small">Rebuilt from the collected battles. A dashed end segment is the gap to the final total (end-of-season defense compensation or uncollected battles). The long dashed line is the promotion line.</p>`;
}

export function renderRivals(list, names = {}) {
  if (!list.length) return `<p class="muted">No head-to-head battles in the seasons that have battle lists.</p>`;
  return `<h2>Rivals</h2><div class="scroll"><table><thead><tr><th>Player</th><th class="r">Shared seasons</th><th class="r">Attacks on them</th><th class="r">Stars</th><th class="r">Attacks by them</th><th class="r">Stars</th></tr></thead><tbody>${list.map((r) => `<tr><td>${link.player(r.tag, names[r.tag] ?? r.tag)}</td><td class="r">${r.seasons}</td><td class="r">${r.attacks}</td><td class="r">${r.starsFor}</td><td class="r">${r.defenses}</td><td class="r">${r.starsAgainst}</td></tr>`).join("")}</tbody></table></div>`;
}

export function renderHours({ total, seasons }) {
  const max = Math.max(...total);
  if (!max) return `<p class="muted">No collected attacks in the recent seasons.</p>`;
  const local = (h) => new Date(Date.UTC(2026, 0, 1, h)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const bars = total.map((n, h) => `<g><title>${h}:00 UTC (${local(h)} your time): ${n} attacks</title><rect x="${h * 25 + 2}" y="${110 - (n * 100) / max}" width="21" height="${(n * 100) / max}" fill="#6cb6ff"/>${h % 3 === 0 ? `<text x="${h * 25 + 12}" y="124" font-size="10" text-anchor="middle" fill="currentColor">${h}</text>` : ""}</g>`).join("");
  return `<h2>Activity by hour (UTC)</h2><svg viewBox="0 0 600 128" style="width:100%;max-width:600px;height:auto" role="img" aria-label="Attacks by hour of day">${bars}</svg>
  <p class="muted small">Collected attacks from ${seasons} recent season${seasons === 1 ? "" : "s"}. Point at a bar to see your local time.</p>`;
}

export function renderClan(c) {
  if (!c) return `<p class="muted">Clan data has not been published yet.</p>`;
  const tabs = c.seasons.map((s) => (s.id === c.season.id ? `<strong>${esc(s.date)}</strong>` : `<a href="#/clan/${encodeURIComponent(c.tag)}?season=${s.id}">${esc(s.date)}</a>`)).join(" · ");
  return `<h1>${esc(c.name ?? c.tag)}</h1><p class="muted">${esc(c.tag)} · ${c.members.length} tracked player${c.members.length === 1 ? "" : "s"}</p><p>${tabs}</p>
  <div class="scroll"><table><thead><tr><th>Player</th><th>Tier</th><th class="r">Trophies</th><th class="r">Attack wins</th><th>Group</th></tr></thead><tbody>${c.members.map((x) => `<tr><td>${link.player(x.tag, x.name)}</td><td>${esc(tierName(x.tier))}</td><td class="r">${num(x.trophies)}</td><td class="r">${num(x.wins)}</td><td>${link.group(c.season.id, x.grp, "view")}</td></tr>`).join("")}</tbody></table></div>`;
}
