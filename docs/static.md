# Static website (Cloudflare R2 + Pages, no server)

Data flow: Postgres -> `export:sqlite` (shards) -> `export:static` (bucketed gzip JSON) -> `publish:r2` (bucket) <- the website in `apps/web/public` (Cloudflare Pages) reads it with plain `fetch`.

## Weekly routine (after the aggregator and layers finished the new season)
```
npm run export:sqlite          # new season shard + core.sqlite + names.sqlite
npm run export:static          # only new/changed seasons are rebuilt; names are rebuilt (about the whole names set)
npm run publish:r2 -- --dry    # what would be uploaded
npm run publish:r2             # uploads new files, then manifest.json, then deletes unreferenced files
```
Local preview without Cloudflare: `npm run web:dev` and open http://127.0.0.1:8787 (serves `apps/web/public` and `STATIC_DIR` as `/data`).

## One-time Cloudflare setup
1. R2 -> create a bucket (for example `coc-data`). R2 may ask for a payment method even though the free allowance (10 GB storage, 1M writes and 10M reads per month, free egress) should cover this; check the dashboard before you rely on it.
2. Make it publicly readable: attach a custom domain (recommended; served through Cloudflare's cache, so repeated reads do not hit R2) or enable the r2.dev URL (fine for testing, rate limited).
3. Bucket CORS policy (replace the origin with your Pages URL):
```json
[{ "AllowedOrigins": ["https://YOUR-PROJECT.pages.dev"], "AllowedMethods": ["GET", "HEAD"], "AllowedHeaders": ["*"], "MaxAgeSeconds": 86400 }]
```
4. R2 -> Manage API tokens -> create a token with Object Read & Write on that bucket. Put in `.env`:
```
R2_ACCOUNT_ID=...  R2_ACCESS_KEY_ID=...  R2_SECRET_ACCESS_KEY=...  R2_BUCKET=coc-data
```
5. Edit `apps/web/public/config.js`: `DATA_BASE = "https://your-bucket-domain"` (no trailing slash).
6. Pages -> create a project from the GitHub repo: build command empty, output directory `apps/web/public`. Or `npx wrangler pages deploy apps/web/public`.

## Layout, sizes, limits
- `manifest.json` is the only mutable file (60 s cache). Everything else lives under a versioned path and is cached for a year; superseded versions are deleted by `publish:r2`.
- A player page = 1 names bucket + 1 bucket per tracked season (parallel GETs). Name search = the prefix index plus up to 30 leaf files. Group page = 1 file. Season page = 1 file.
- Size estimate (from synthetic data, small buckets): about 50 bytes per player and season gzipped, so roughly 0.2 GB per real season plus about 0.2 GB for names. 10 GB therefore holds about 40 seasons; use `EXPORT_KEEP_SEASONS` if you want a cap (`publish:r2` warns above 8 GB).
- Not available yet: cross-season leaderboards, fuzzy or substring name search (prefix only), trophy race charts. Group pages show tags; "Load player names" fetches names on demand.
- Names, tiers and percentiles are shown as exported. Tier display names are in `apps/web/public/lib.js` (`tierName`): check them against the game.
- Fan content: the About page carries the Supercell disclaimer. Re-read Supercell's current Fan Content Policy before launch.

## Tests
`EXPORT_DIR=<sqlite export of test/synthetic.sql data> node --import tsx test/static.ts` builds the static data, serves it with R2-like headers and checks players, groups, overviews, name search (accents, emoji, quotes, a 3000-name prefix) and the page renderers.

## Tuning name search files
Each weekly names rebuild gets a new versioned path, so all name files are uploaded again (R2 free tier: 1M writes per month). `NAMES_LEAF_CAP` (default 4000 names per search file) controls how many files that is: bigger = fewer, larger files. `npm run export:static -- --skip-names` keeps the previous names (new players then show no name until the next names rebuild); a monthly names rebuild is a reasonable compromise.

## Versions
Players use `p/<season>-<ver>`; groups and the season overview use `g|t/<season>-<gver>`. `gver` changes when the learned rules or group cutoffs change (a rules refresh), so a refresh re-uploads only the group files (about 4.6k per season), not the players.
