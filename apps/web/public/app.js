import { DATA_BASE } from "./config.js";
import { loadManifest, getPlayer, getGroup, getSeasonOverview, searchNames, cleanTag } from "./lib.js";
import { renderHome, renderPlayer, renderGroup, renderSeason, renderAbout, renderSearchResults, esc } from "./views.js";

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
    if (parts[0] === "player") show(renderPlayer(await getPlayer(base, manifest, parts[1])));
    else if (parts[0] === "group") {
      const g = await getGroup(base, manifest, parts[1], parts[2]); show(renderGroup(g));
      if (g) document.getElementById("view").insertAdjacentHTML("beforeend", `<p><button id="names">Load player names</button></p>`),
        document.getElementById("names").onclick = async (ev) => { ev.target.disabled = true; const names = {}; await Promise.all(g.members.map(async (x) => { const p = await getPlayer(base, { ...manifest, seasons: [], history: [] }, x.tag); if (p.name) names[x.tag] = p.name; })); show(renderGroup(g, names)); };
    }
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
