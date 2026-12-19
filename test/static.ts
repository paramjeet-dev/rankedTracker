// End-to-end test of the static site data: SQLite export (EXPORT_DIR, built from a scratch database) -> static builder -> HTTP server with the same headers R2 sends -> the browser library (apps/web/public/lib.js).
// Run: EXPORT_DIR=<sqlite export of the synthetic data> node --import tsx test/static.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import Database from "better-sqlite3";

const src = process.env.EXPORT_DIR; if (!src) throw new Error("set EXPORT_DIR to a sqlite export (see test/synthetic.sql)");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coc-static-"));
const exp = path.join(tmp, "export"), out = path.join(tmp, "static"); fs.mkdirSync(exp);
for (const f of fs.readdirSync(src).filter((f) => f.endsWith(".sqlite"))) fs.copyFileSync(path.join(src, f), path.join(exp, f));
process.env.EXPORT_DIR = exp; process.env.STATIC_DIR = out;

// extra names: a big prefix (forces splitting), accents, emoji, quotes
const ndb = new Database(path.join(exp, "names.sqlite"));
const ins = ndb.prepare("insert or replace into names values (?,?,?,?)");
ndb.transaction(() => {
  for (let i = 0; i < 3000; i++) ins.run(`#DRG${i}`, `Dragon${i}`, "#CLAN1", 1611550800);
  ins.run("#EM1", "Émile", "#C2", 1611550800); ins.run("#EM2", "émilie", "#C2", 1610946000); ins.run("#FIRE", "🔥Fire", null, 1611550800); ins.run("#WEI", 'Wei "The, Boss"', "#C3", 1611550800);
})(); ndb.close();

const { runStatic } = await import("@coc/export");
const lib = await import("../apps/web/public/lib.js");
const manifest = await runStatic({ force: true });
assert.equal(manifest.seasons.length, 3);

const server = http.createServer((req, res) => {
  const p = path.join(out, decodeURIComponent(new URL(req.url!, "http://x").pathname));
  if (!p.startsWith(out) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  const gzipped = p.endsWith(".gz");
  res.writeHead(200, { "content-type": "application/json", ...(gzipped ? { "content-encoding": "gzip" } : {}), "cache-control": p.endsWith("manifest.json") ? "max-age=60" : "public, max-age=31536000, immutable" });
  fs.createReadStream(p).pipe(res);
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
try {
  const m = await lib.loadManifest(base);
  assert.equal(m.seasons[0].id, manifest.seasons[0].id);

  // player: every season, every field equals the SQLite shard
  const pl = await lib.getPlayer(base, m, "p1_7");
  assert.equal(pl.tag, "#P1_7"); assert.equal(pl.seasons.length, 3);
  for (const s of pl.seasons) {
    const db = new Database(path.join(exp, `season-${s.season}.sqlite`), { readonly: true });
    const row = db.prepare("select * from p where tag = ?").get("#P1_7") as any; db.close();
    for (const k of lib.ROW) assert.equal(s[k], row[k], `${s.date} ${k}`);
  }
  assert.ok(pl.name !== null, "name from n/ bucket");
  const none = await lib.getPlayer(base, m, "#NOPE9"); assert.deepEqual([none.seasons.length, none.name], [0, null]);

  // group: 100 members sorted by rank, header equals core.groups
  const s0 = m.seasons[0].id; const core = new Database(path.join(exp, "core.sqlite"), { readonly: true });
  const g = await lib.getGroup(base, m, s0, "#G1");
  assert.equal(g.members.length, 100); assert.deepEqual(g.members.map((x: any) => x.rank), Array.from({ length: 100 }, (_, i) => i + 1));
  const ch = core.prepare("select * from groups where season_id = ? and grp = ?").get(s0, "#G1") as any;
  assert.deepEqual([g.pl, g.px, g.pn, g.dl, g.dn, g.t], [ch.promote_line, ch.promote_next, ch.promote_n, ch.demote_line, ch.demote_n, ch.tier]);
  assert.equal(await lib.getGroup(base, m, s0, "#NOGROUP"), null);

  // season overview: top lists sorted, names attached
  const ov = await lib.getSeasonOverview(base, m, s0);
  assert.deepEqual(Object.keys(ov.tiers).sort(), ["26", "27", "28", "29", "30", "31", "32", "33"]);
  const stars = ov.tiers["26"].top.stars; assert.ok(stars.length > 0 && stars.length <= 100);
  for (let i = 1; i < stars.length; i++) assert.ok(stars[i - 1][1] >= stars[i][1]);
  const defs = ov.tiers["26"].top.def; for (let i = 1; i < defs.length; i++) assert.ok(defs[i - 1][1] <= defs[i][1]);
  assert.ok(ov.tiers["26"].rule && ov.outcomes.length > 0);

  // name search: prefix, accents, emoji, quotes, huge prefix
  const dr = await lib.searchNames(base, m, "dragon1", 500); assert.ok(dr.length >= 1111 || dr.length === 500, `dragon1 -> ${dr.length}`); assert.ok(dr.every((x: any) => x.name.toLowerCase().startsWith("dragon1")));
  assert.deepEqual((await lib.searchNames(base, m, "ÉMI")).map((x: any) => x.tag).sort(), ["#EM1", "#EM2"].sort());
  assert.equal((await lib.searchNames(base, m, "🔥f"))[0].tag, "#FIRE");
  assert.equal((await lib.searchNames(base, m, 'wei "the'))[0].tag, "#WEI");
  assert.deepEqual(await lib.searchNames(base, m, "x"), []);
  // views render real data without leaking undefined/NaN/null
  const views = await import("../apps/web/public/views.js");
  const html = [views.renderHome(m), views.renderPlayer(pl), views.renderPlayer(none), views.renderGroup(g), views.renderGroup(g, { [g.members[0].tag]: "<b>Evil</b>" }), views.renderGroup(null),
    ...["stars", "three", "perf", "def", "trophies"].map((k) => views.renderSeason(ov, { tier: "27", metric: k })), views.renderSearchResults(dr.slice(0, 3), "dragon1"), views.renderSearchResults([], "zz"), views.renderAbout()];
  for (const h of html) assert.ok(!/undefined|NaN|>null<|Infinity/.test(h), `bad value in view: ${h.match(/.{30}(undefined|NaN|>null<|Infinity).{30}/)?.[0]}`);
  assert.ok(views.renderGroup(g, { [g.members[0].tag]: "<b>Evil</b>" }).includes("&lt;b&gt;Evil"), "names are escaped");
  assert.ok(views.renderPlayer(pl).includes("▲") || views.renderPlayer(pl).includes("▼") || pl.seasons.every((s: any, i: number, a: any[]) => i === 0 || s.tier === a[i - 1].tier), "promotion markers");
  console.log("static.ts: all assertions passed");
} finally { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
