import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

/**
 * Local-only automatic backups. The browser POSTs a gzipped export once a day;
 * this writes it atomically to <project>/backups and prunes old files:
 * the last 7 daily backups plus the first backup of each of the last 12 months.
 */
const KEEP_DAILY = 7;
const KEEP_MONTHLY = 12;
const NAME = /^typing-trainer-(\d{4}-\d{2}-\d{2})\.json\.gz$/;

export function prune(files: string[]): string[] {
  const dated = files
    .map((f) => [f, NAME.exec(f)?.[1]] as const)
    .filter((x): x is readonly [string, string] => !!x[1])
    .sort((a, b) => b[1].localeCompare(a[1]));
  const keep = new Set(dated.slice(0, KEEP_DAILY).map((x) => x[0]));
  const months = new Map<string, string>();
  for (const [f, d] of [...dated].reverse()) if (!months.has(d.slice(0, 7))) months.set(d.slice(0, 7), f);
  [...months.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, KEEP_MONTHLY).forEach(([, f]) => keep.add(f));
  return dated.map((x) => x[0]).filter((f) => !keep.has(f));
}

function handler(dir: string) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = req.url ?? "";
    if (!url.startsWith("/api/backup")) return next();
    // Only accept requests from this machine.
    const ip = req.socket.remoteAddress ?? "";
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip)) {
      res.statusCode = 403;
      return res.end();
    }
    if (req.method === "GET") {
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => NAME.test(f)).sort() : [];
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ dir, files }));
    }
    if (req.method !== "POST") {
      res.statusCode = 405;
      return res.end();
    }
    const date = new URL(url, "http://x").searchParams.get("date") ?? "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      res.statusCode = 400;
      return res.end("bad date");
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const body = Buffer.concat(chunks);
        if (body.length < 20 || body[0] !== 0x1f || body[1] !== 0x8b) throw new Error("expected gzip body");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `typing-trainer-${date}.json.gz`);
        const tmp = file + ".tmp";
        fs.writeFileSync(tmp, body);
        fs.renameSync(tmp, file); // atomic replace: never a half-written backup
        for (const f of prune(fs.readdirSync(dir))) fs.unlinkSync(path.join(dir, f));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, file, bytes: body.length }));
      } catch (e) {
        res.statusCode = 500;
        res.end(String(e));
      }
    });
  };
}

export function backupPlugin(): Plugin {
  let dir = "";
  return {
    name: "typetrainer-backups",
    configResolved(c) {
      dir = path.resolve(c.root, "backups");
    },
    configureServer(s) {
      s.middlewares.use(handler(dir));
    },
    configurePreviewServer(s) {
      s.middlewares.use(handler(dir));
    },
  };
}
