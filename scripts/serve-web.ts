/** Local preview: the website at / and the static data at /data (same headers R2 would send). `npm run web:dev` then open http://127.0.0.1:8787 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const site = path.resolve("apps/web/public"), data = path.resolve(process.env.STATIC_DIR ?? path.join("data", "static")), port = Number(process.env.PORT ?? 8787);
const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".gz": "application/json" };
http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url!, "http://x").pathname);
  const [rootDir, rel] = u.startsWith("/data/") ? [data, u.slice(6)] : [site, u === "/" ? "index.html" : u.slice(1)];
  const p = path.join(rootDir, rel);
  if (!p.startsWith(rootDir) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end("not found"); }
  res.writeHead(200, { "content-type": types[path.extname(p)] ?? "application/octet-stream", ...(p.endsWith(".gz") ? { "content-encoding": "gzip" } : {}) });
  fs.createReadStream(p).pipe(res);
}).listen(port, "127.0.0.1", () => console.log(`site http://127.0.0.1:${port}  data ${data}`));
