/**
 * Standalone launcher: serves the built app on the same origin as `npm start`
 * (http://localhost:5317, so browser data is shared), writes backups next to
 * the executable, and opens the default browser. Packaged as a single .exe by
 * scripts/build-exe.mjs (Node single executable application).
 */
import { exec } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { handler } from "./backup-plugin";

const PORT = Number(process.env.TYPETRAINER_PORT) || 5317; // keep 5317: browser data is per origin
const URL_ = `http://localhost:${PORT}/`;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

interface Sea {
  isSea(): boolean;
  getAsset(key: string): ArrayBuffer;
}
let sea: Sea | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  sea = require("node:sea") as Sea;
  if (!sea.isSea()) sea = null;
} catch {
  sea = null;
}

const exeDir = sea ? path.dirname(process.execPath) : process.cwd();
const distDir = path.join(process.cwd(), "dist");

/** Built files: embedded in the .exe, or read from dist/ when run with plain node. */
function asset(rel: string): Buffer | null {
  if (rel.includes("..")) return null;
  if (sea) {
    try {
      return Buffer.from(sea.getAsset(rel));
    } catch {
      return null;
    }
  }
  const file = path.join(distDir, rel);
  return fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file) : null;
}

function openBrowser(): void {
  if (process.env.TYPETRAINER_NO_BROWSER) return;
  const cmd = process.platform === "win32" ? `start "" "${URL_}"` : process.platform === "darwin" ? `open "${URL_}"` : `xdg-open "${URL_}"`;
  exec(cmd, () => undefined);
}

const backups = handler(path.join(exeDir, "backups"));

const server = http.createServer((req, res) => {
  backups(req, res, () => {
    const p = decodeURIComponent(new URL(req.url ?? "/", URL_).pathname).replace(/^\/+/, "");
    const body = asset(p || "index.html") ?? (path.extname(p) ? null : asset("index.html"));
    if (!body) {
      res.statusCode = 404;
      return res.end("not found");
    }
    const ext = path.extname(p || "index.html");
    res.setHeader("content-type", TYPES[ext] ?? "application/octet-stream");
    if (p.startsWith("assets/")) res.setHeader("cache-control", "public, max-age=31536000, immutable");
    else res.setHeader("cache-control", "no-cache");
    res.end(body);
  });
});

server.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EADDRINUSE") {
    // Already running (or `npm start` is): just open it.
    console.log("typetrainer is already running; opening it in your browser.");
    openBrowser();
    setTimeout(() => process.exit(0), 1500);
    return;
  }
  console.error(e);
  setTimeout(() => process.exit(1), 10_000);
});

server.listen(PORT, "127.0.0.1", () => {
  // "localhost" may resolve to IPv6 first; listen there too (best effort).
  const v6 = http.createServer((req, res) => server.emit("request", req, res));
  v6.on("error", () => undefined);
  v6.listen(PORT, "::1");
  console.log("typetrainer is running at " + URL_);
  console.log("Backups are saved in " + path.join(exeDir, "backups"));
  console.log("");
  console.log("Keep this window open while you practise. Close it to stop.");
  openBrowser();
});
