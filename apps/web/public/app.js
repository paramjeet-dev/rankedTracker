import { DATA_BASE } from "./config.js";
import { loadManifest, getPlayer, getGroup, getBattles, raceSeries, getRivals, getHours, getClan, getSeasonOverview, searchNames, cleanTag } from "./lib.js";
import { renderHome, renderPlayer, renderGroup, renderSeason, renderAbout, renderSearchResults, renderRace, renderRivals, renderHours, renderClan, esc } from "./views.js";

async function namesFor(tags) {
  const names = {};
  await Promise.all(tags.map(async (t) => { const p = await getPlayer(base, { ...manifest, seasons: [], history: [] }, t); if (p.name) names[t] = p.name; }));
  return names;
}
/** A button under the page that loads something on demand; it only draws if the page has not changed meanwhile. */
function lazyButton(label, load) {
  view.insertAdjacentHTML("beforeend", `<div><p><button>${label}</button></p></div>`);
  const host = view.lastElementChild, button = host.querySelector("button");
  button.onclick = async () => { button.disabled = true; try { await load(host); } catch (e) { host.innerHTML = `<p class="muted">Could not load: ${esc(e.message)}</p>`; } };
}
const view = document.getElementById("view"), form = document.getElementById("search"), box = document.getElementById("q");
let manifest;
const base = DATA_BASE;
const show = (html) => { view.innerHTML = html; window.scrollTo(0, 0); };
const err = (e) => show(`<h1>Something went wrong</h1><p class="muted">${esc(e.message)}. If this keeps happening, the data may be updating: try again in a minute.</p>`);

async function route() {
  try {
    manifest ??= await loadManifest(base);
    const [path, query = ""] = decodeURIComponent(location.hash.slice(1) || "/").split("?"), parts = path.split("/").filter(Boolean), q = new URLSearchParams(query);
    show(`<p class="muted">Loading…</p>`);
    if (parts[0] === "player") {
      const p = await getPlayer(base, manifest, parts[1]); show(renderPlayer(p));
      if (p.seasons.length && manifest.hours?.length) lazyButton("Show activity by hour", async (host) => { host.innerHTML = renderHours(await getHours(base, manifest, p.tag)); });
      if (p.seasons.some((s) => manifest.race?.some((r) => r.id === s.season))) lazyButton("Show rivals", async (host) => {
        const list = await getRivals(base, manifest, p.tag, p.seasons);
        host.innerHTML = renderRivals(list, await namesFor(list.map((r) => r.tag)));
      });
    }
    else if (parts[0] === "group") {
      const g = await getGroup(base, manifest, parts[1], parts[2]); show(renderGroup(g));
      if (g) {
        let names = {};
        const roster = async () => (names = await namesFor(g.members.map((x) => x.tag)));
        if (manifest.race?.some((r) => r.id === g.season.id)) lazyButton("Show trophy race", async (host) => {
          const battles = await getBattles(base, manifest, g.season.id, g.grp);
          if (!battles) { host.innerHTML = `<p class="muted">No battles collected for this group.</p>`; return; }
          const series = raceSeries(battles); await roster();
          const draw = (pick) => { host.innerHTML = renderRace(g, series, names, pick); host.querySelector("#pick").onchange = (ev) => draw(ev.target.value); };
          draw("");
        });
        lazyButton("Load player names", async () => { await roster(); const table = view.querySelector("table"), tmp = document.createElement("div"); tmp.innerHTML = renderGroup(g, names); table.replaceWith(tmp.querySelector("table")); });
      }
    }
    else if (parts[0] === "clan") show(renderClan(await getClan(base, manifest, parts[1], q.get("season") ?? undefined)));
    else if (parts[0] === "season") show(renderSeason(await getSeasonOverview(base, manifest, parts[1]), { tier: q.get("tier") ?? undefined, metric: q.get("metric") ?? undefined }));
    else if (parts[0] === "about") show(renderAbout());
    else show(renderHome(manifest));
  } catch (e) { err(e); }
}
form.addEventListener("submit", async (ev) => {
  ev.preventDefault(); const t = box.value.trim(); if (!t) return;
  if (/^#?[0-9A-Za-z]{4,12}$/.test(t) && (t.startsWith("#") || /\d/.test(t))) { location.hash = `#/player/${encodeURIComponent(cleanTag(t))}`; return; }
  try { manifest ??= await loadManifest(base); show(`<p class="muted">Searching…</p>`); show(`<h1>Players named “${esc(t)}”</h1>${renderSearchResults(await searchNames(base, manifest, t), t)}`); } catch (e) { err(e); }
});
addEventListener("hashchange", route); route();
