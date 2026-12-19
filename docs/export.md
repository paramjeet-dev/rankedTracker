# SQLite export (feeds the API)

`npm run export:sqlite -- --plan | (no flags) | --season <id> [--force] | --keep-last N`. Run after the aggregator and layers finished the season. Reads Postgres only. `npm install` first (adds better-sqlite3).

| File | Contents |
|---|---|
| `core.sqlite` | `seasons` (coverage %, quality label full/good/partial, rules_all_observed), `tiers`, `groups` (difficulty, group-of-death, promotion/demotion line, gap, tie, bubble), `rules` (learned promote/demote counts), `rank_outcomes`, `tier_summary`, `expected_stars` |
| `names.sqlite` | player_tag -> latest name, clan tag, last season seen (one row per player) |
| `season-<id>.sqlite` | table `p`: one row per member, integers only. Look up by `tag` (primary key) or `grp` + `rank` (group page) |

Scaled integers in `p`: avg_stars, exp_stars, def_conceded x100; three_star, hundred, near_miss, perf, def_hold, def_vs_exp x1000; sos_z x100; opp_trophies and sos_delta in trophies. `pct_*` are 0..100 percentiles inside the (season, tier): three_star, avg_stars, perf (attackers with a complete log and 10+ attacks), def (defenders with 5+ defenses and a complete log, higher = better defense), trophies (everyone). `flags`: 1 = attack log complete, 2 = defense log complete. Rank uses the same tie-break as the layers.

- Shards are rebuilt only when the aggregator or layers finished that season again (or `--force`). `core.sqlite` is rebuilt every run (small). Files are written as `.tmp` then renamed, so a reader never sees a half file.
- Seasons with `probe` coverage (<20%) or without finished aggregator and layers are skipped.
- Size: about 100-110 bytes per player (4M players = roughly 0.4-0.45 GB per season) plus a few MB of core. Copy only the newest N shards to a small VPS (`EXPORT_KEEP_SEASONS=N` deletes older ones in the export folder).
