# Aggregator v2

Reads layers A/B/C, writes only derived tables (`trophy_timeline`, `player_season_stats`, `player_hour_hist`, `group_stats`, `expected_stars_model`) and `system_state` keys `agg:*`.

- `npm run start:aggregator -- --plan` read-only report. `-- --once` build what is ready and exit. No flag: keep polling. `--season <id>`, `--rebuild`, `--fit-model`.
- A season is built only when: ended + `AGG_GRACE_H` (74h), no queued roster/memberlog jobs for it (`job.season_id`), no API calls for it in the last 5 min.
- Work is chunked by group (`AGG_CHUNK_GROUPS`, default 3000). One chunk = one transaction that also saves the resume cursor. Ctrl+C is safe; the next run resumes.
- All writes are upserts; re-running is harmless. State: `select key, value->>'status', value->>'cursor' from system_state where key like 'agg:%'`.
- Expected-stars model: fitted once from a 10% group sample of ready seasons and frozen (`agg:model`), so scores are comparable across seasons. `--fit-model` refits.
- Timeline: `AGG_TIMELINE=sample` (default, 2% of groups by hash), `all` (about 140 bytes x 2 rows per battle, ~11 GB per season) or `off`. The trophy race can be computed on demand from `battle`.
- Guards: single instance (advisory lock), `AGG_MIN_FREE_GB` (default 30) on `AGG_DISK_PATH`, 30 min statement timeout per chunk, `AGG_THROTTLE_MS` between chunks.
- Group difficulty: `basis='prior'` only if at least 50% of members have a same-tier row in the previous season's `player_season`; z-scores are computed within (tier, basis) cohorts of 30+ groups. Run `npm run derive-season -- <id>` for Oct 12/19/26 first.
