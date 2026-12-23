/**
 * The whole weekly run, in order, stopping at the first failure.
 *   npm run weekly -- [--season <id>] [--dry-run] [--from <step>] [--no-publish] [--force]
 * --force builds even when roster or log coverage is below WEEKLY_MIN_COVERAGE_PCT (95).
 * BACKUP_DIR (ideally another disk) receives the Parquet archive and a dump of the non-battle tables.
 * Dropping battle partitions stays manual: npm run archive -- drop --eligible [--apply]
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { sql, log, aggOpts, inspectSeason, seasonState, layersState, iso } from "@coc/core";
import { archiveCfg, listCandidates } from "@coc/archive";

const argv = process.argv.slice(2), flag = (f: string) => argv.includes(f);
const value = (f: string) => (flag(f) ? argv[argv.indexOf(f) + 1] : undefined);
const WEEK = 604800, READY_AFTER = 74 * 3600, ANCHOR = 1797224400; // a Monday 05:00 UTC season start
const scripts = JSON.parse(fs.readFileSync("package.json", "utf8")).scripts as Record<string, string>;

function run(cmd: string, args: string[], shell = false) {
  const r = spawnSync(cmd, args, { stdio: "inherit", shell });
  if (r.status !== 0) throw new Error(`${cmd} ${args[0] ?? ""} ${args[1] ?? ""} failed (${r.error?.message ?? `exit ${r.status}`})`);
}
const npm = (script: string, ...args: string[]) => run("npm", ["run", script, "--", ...args], process.platform === "win32");

let code = 0;
try {
  const now = Math.floor(Date.now() / 1000);
  const latest = ANCHOR + Math.floor((now - READY_AFTER - WEEK - ANCHOR) / WEEK) * WEEK;
  const season = Number(value("--season") ?? latest), id = String(season);
  if (!Number.isInteger(season) || (season - ANCHOR) % WEEK !== 0) throw new Error(`${value("--season")} is not a season id`);
  if (season > latest) throw new Error(`${iso(season)} is not ready: wait until 74 hours after it ends`);

  async function checkCoverage() {
    const [g] = await sql<{ total: number; rostered: number }[]>`select count(*)::int total, count(roster_fetched_at)::int rostered from league_group where season_id = ${season}`;
    const i = await inspectSeason(season, aggOpts()), rostered = g.total ? (100 * g.rostered) / g.total : 0, logs = 100 * i.coverage;
    const min = Number(process.env.WEEKLY_MIN_COVERAGE_PCT ?? 95);
    log("weekly", `${iso(season)}: ${g.total.toLocaleString()} groups, ${rostered.toFixed(1)}% rostered, ${logs.toFixed(1)}% final logs`);
    if (flag("--force")) return;
    if (!i.ready) throw new Error(`aggregator says not ready: ${i.reason}`);
    if (rostered < min || logs < min) throw new Error(`coverage is below ${min}%: finish the sweep first, or add --force`);
  }

  async function backup() {
    const to = process.env.BACKUP_DIR, c = archiveCfg();
    if (!to) { log("weekly", "WARNING: BACKUP_DIR is not set, nothing was backed up"); return; }
    fs.mkdirSync(to, { recursive: true });
    if (path.parse(path.resolve(to)).root === path.parse(path.resolve(c.dir)).root) log("weekly", "WARNING: BACKUP_DIR is on the same drive as the archive");
    fs.cpSync(c.dir, path.join(to, "archive"), { recursive: true, filter: (f) => !f.endsWith(".part") });
    const tmp = path.join(to, "tables.dump.part");
    run("pg_dump", ["-Fc", "-f", tmp, "--exclude-table-data=battle_*", process.env.DATABASE_URL!]);
    fs.renameSync(tmp, path.join(to, "tables.dump")); // the previous dump survives a failed run
  }

  const steps: [string, () => unknown][] = [
    ["check", checkCoverage],
    ["aggregate", async () => { npm("start:aggregator", "--once", "--season", id); if ((await seasonState(season))?.status !== "done") throw new Error("aggregator did not finish the season"); }],
    ["layers", async () => { npm("layers", "--once"); if ((await layersState(season))?.status !== "done") throw new Error("layers did not finish the season"); }],
    ["archive", async () => {
      const c = (await listCandidates(archiveCfg())).find((x) => x.season === season);
      if (c?.archive === "exported" || c?.archive === "dropped") log("weekly", "already archived");
      else npm("archive", "export", id);
    }],
    ["backup", backup],
    ...["sqlite", "race", "hours", "clans"].filter((n) => scripts[`export:${n}`]).map((n): [string, () => unknown] => [n, () => npm(`export:${n}`)]),
    ["static", () => npm("export:static", "--skip-names")],
    ...(flag("--no-publish") ? [] : [["publish", () => npm("publish:r2")] as [string, () => unknown]]),
  ];

  const from = value("--from"), start = from ? steps.findIndex(([n]) => n === from) : 0;
  if (start < 0) throw new Error(`unknown step ${from}; steps: ${steps.map(([n]) => n).join(", ")}`);
  log("weekly", `${iso(season)} (${season}) | ${steps.slice(start).map(([n]) => n).join(" -> ")}`);
  if (flag("--dry-run")) await checkCoverage();
  else for (const [name, step] of steps.slice(start)) {
    log("weekly", `=== ${name} ===`);
    try { await step(); } catch (e: any) { throw new Error(`step "${name}": ${e.message}\nFix it, then: npm run weekly -- --season ${id} --from ${name}`); }
  }
  log("weekly", flag("--dry-run") ? "dry run only, nothing changed" : "done");
} catch (e: any) { log("weekly", "STOPPED:", e?.message ?? e); code = 1; }
await sql.end();
process.exit(code);
