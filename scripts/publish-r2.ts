/**
 * Upload the static site data to Cloudflare R2 (S3 API). Only new files are uploaded (everything except manifest.json is versioned and immutable),
 * manifest.json goes last so visitors never see a half-uploaded build, then files the manifest no longer references are deleted.
 *   npm run publish:r2 [-- --dry] [--no-prune]
 * Env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, STATIC_DIR (default data/static). R2_ENDPOINT overrides the endpoint (tests).
 */
import fs from "node:fs";
import path from "node:path";
import { S3Client, ListObjectsV2Command, PutObjectCommand, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { log } from "@coc/core";

const argv = process.argv.slice(2), dry = argv.includes("--dry"), prune = !argv.includes("--no-prune");
const root = process.env.STATIC_DIR ?? path.join("data", "static");
const need = (k: string) => process.env[k] ?? (() => { throw new Error(`${k} is not set`); })();
const bucket = need("R2_BUCKET");
const s3 = new S3Client({ region: "auto", endpoint: process.env.R2_ENDPOINT ?? `https://${need("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`, forcePathStyle: !!process.env.R2_ENDPOINT,
  credentials: { accessKeyId: need("R2_ACCESS_KEY_ID"), secretAccessKey: need("R2_SECRET_ACCESS_KEY") } });

const walk = (d: string, rel = ""): string[] => fs.readdirSync(path.join(d, rel), { withFileTypes: true }).flatMap((e) => e.name.startsWith(".") || e.name.endsWith(".tmp") ? [] : e.isDirectory() ? walk(d, path.posix.join(rel, e.name)) : [path.posix.join(rel, e.name)]);
async function listRemote() { const m = new Map<string, number>(); let token: string | undefined; do { const r = await s3.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token })); for (const o of r.Contents ?? []) m.set(o.Key!, o.Size ?? 0); token = r.NextContinuationToken; } while (token); return m; }

let code = 0;
try {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  const local = walk(root).filter((f) => f !== "manifest.json"), remote = await listRemote();
  const todo = local.filter((f) => remote.get(f) !== fs.statSync(path.join(root, f)).size);
  const bytes = todo.reduce((a, f) => a + fs.statSync(path.join(root, f)).size, 0);
  const total = local.reduce((a, f) => a + fs.statSync(path.join(root, f)).size, 0);
  log("r2", `${local.length.toLocaleString()} files (${(total / 2 ** 30).toFixed(2)} GB) locally, ${remote.size.toLocaleString()} in the bucket, ${todo.length.toLocaleString()} to upload (${(bytes / 2 ** 20).toFixed(0)} MB)`);
  if (total > 8 * 2 ** 30) log("r2", "WARNING: over 8 GB; R2's free tier is 10 GB. Export fewer seasons (EXPORT_KEEP_SEASONS) or delete old ones.");
  if (dry) { log("r2", "dry run: nothing uploaded"); }
  else {
    let done = 0, i = 0;
    const worker = async () => { for (;;) { const f = todo[i++]; if (!f) return;
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: f, Body: fs.readFileSync(path.join(root, f)), ContentType: "application/json", ...(f.endsWith(".gz") ? { ContentEncoding: "gzip" } : {}), CacheControl: "public, max-age=31536000, immutable" }));
      if (++done % 2000 === 0) log("r2", `uploaded ${done.toLocaleString()}/${todo.length.toLocaleString()}`); } };
    await Promise.all(Array.from({ length: 24 }, worker));
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: "manifest.json", Body: fs.readFileSync(path.join(root, "manifest.json")), ContentType: "application/json", CacheControl: "public, max-age=60" }));
    log("r2", `uploaded ${todo.length.toLocaleString()} files and manifest.json (built ${manifest.builtAt})`);
    if (prune) {
      const stale = [...remote.keys()].filter((k) => k !== "manifest.json" && !local.includes(k));
      for (let j = 0; j < stale.length; j += 1000) await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: stale.slice(j, j + 1000).map((Key) => ({ Key })), Quiet: true } }));
      log("r2", `pruned ${stale.length.toLocaleString()} files that the new manifest no longer references`);
    }
  }
} catch (e: any) { log("r2", "ERROR:", e?.message ?? e); code = 1; }
process.exit(code);
