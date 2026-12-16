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

const MAX_BODY = 1024 * 1024 * 1024; // 1 GB, far above any realistic history
export const BACKUP_HEADER = "x-typetrainer-backup";

const localDay = (offsetDays: number) => {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/**
 * Requests must come from this machine *and* from this app. A web page on any
 * other site could otherwise send a simple cross-origin POST to localhost; the
 * custom header forces a CORS preflight, which this server never approves, and
 * a foreign Origin is rejected outright.
 */
export function allowed(ip: string, headers: Record<string, string | string[] | undefined>): boolean {
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip)) return false;
  if (headers[BACKUP_HEADER] !== "1") return false;
  const origin = headers.origin;
  if (typeof origin === "string" && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) return false;
  const site = headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin" && site !== "none") return false;
  return true;
}

export function handler(dir: string) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = req.url ?? "";
    if (!url.startsWith("/api/backup")) return next();
    if (!allowed(req.socket.remoteAddress ?? "", req.headers)) {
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
    // Only today (±1 day for timezone/midnight edges): future dates could otherwise push real backups out.
    if (![localDay(-1), localDay(0), localDay(1)].includes(date)) {
      res.statusCode = 400;
      return res.end("bad date");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        res.statusCode = 413;
        res.end();
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (size > MAX_BODY) return;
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
