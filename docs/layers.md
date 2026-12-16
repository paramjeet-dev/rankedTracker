# Derived layers

`npm run layers -- --plan` / `-- --once [--season <id>] [--rebuild]`. Run after the aggregator finished the season (it shares the aggregator's lock). Needs migration 007.

| Table | Grain | Meaning |
|---|---|---|
| `player_season_profile` | player, season | Defense: stars/3-star/hold rate conceded, `def_vs_expected` (>0 = worse than the matchup predicts, same frozen model as attacks), average attacker trophies. Schedule: `avg_opp_trophies`, `avg_opp_diff`, `avg_opp_rank_pct`, `sos_delta` (vs random opponents excluding self), `sos_z` (delta / (group stddev / sqrt(attacks)); about N(0,1) for a random schedule) |
| `promotion_rank_stats` | season, tier, rank | outcome counts by final rank (groups of exactly 100) |
| `league_rules_empirical` | season, tier | promote/demote counts per 100 learned from outcomes; basis `observed`, `carried` (earlier season) or `config` (`league_tier`) |
| `group_cutoffs` | season, group | trophies at the promotion line and demotion line, gap to the next rank, tie flag, bubble size (players within 40 trophies) |

- Final rank = trophies desc, then average attack stars, then tag (same as `derivePlayerSeasons`).
- Next-season tier comes from `player_season(s+1)`, else the player's group tier in the s+1 roster. Promotions out of tier 33 and demotions out of 26 are only visible through `player_season` rows, so those sides fall back to `carried`/`config` until history rows exist. An observed rule must be plausible (promote 5..80, demote 5..60, 30+ groups, 50% of ranks known).
- A season is marked stale when the aggregator rebuilt it, or when next-season outcomes grew by 20%+ while some tier was not `observed`. `--once` then rebuilds it.
- Percentiles are deliberately not stored: compute them when building the SQLite export.
- Cost estimate: ~0.6 GB per season for `player_season_profile` (4M rows).
