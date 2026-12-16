# Parquet archive

`npm run archive -- plan | export <id>|--eligible | verify <id> | drop <id>|--eligible [--apply] | restore <id>`. Needs `ARCHIVE_DIR`.

Per season: `season=<id>/battles.parquet` (sorted by group_tag, zstd), `members.parquet`, `groups.parquet`, `manifest.json` (rows, bytes, sha256).
- `export` never changes Postgres. It verifies group by group (rows, stars, destruction, gains, null counts, timestamps to the microsecond, tag lengths) and publishes only on a match.
- `drop` is a dry run unless `--apply`. It re-verifies right before `DETACH PARTITION` + `DROP TABLE`, and refuses unless the aggregator AND layers are done and the season is older than the newest `ARCHIVE_KEEP_SEASONS` ended seasons.
- A dropped season is skipped by the aggregator and layers (`wait: restore first`). `restore` rebuilds the partition from the file and re-verifies.
- Weekly routine: after the aggregator and layers finish a season, `export <id>`, copy `ARCHIVE_DIR` to a second location, then `drop --eligible --apply` when disk is needed.
- Parquet is also a backup of raw battles (not of the other tables: still use pg_dump for those). Query it directly: `select * from read_parquet('.../season=*/battles.parquet') where group_tag = '#...'`.
