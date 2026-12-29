/**
 * Cloudflare Worker for the hosted version: serves the built app (static assets) and a
 * small sync API backed by D1. No accounts or e-mail: a browser gets a random id and a
 * secret token (its "sync code"), and every round it records is stored under that id,
 * so progress survives clearing the browser and can be restored on another device.
 *
 * Everything is sized for Cloudflare's free tier: one row per round (~3 KB gzipped),
 * batched uploads, and hard per-user and per-IP caps.
 */

// Minimal types for the parts of the Workers runtime used here (no extra dependency).
interface D1Result<T> {
  results: T[];
}
interface D1Prepared {
  bind(...v: unknown[]): D1Prepared;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<D1Result<T>>;
  run(): Promise<unknown>;
}
interface D1Database {
  prepare(sql: string): D1Prepared;
  batch(stmts: D1Prepared[]): Promise<unknown[]>;
}
interface Env {
  DB: D1Database;
  ASSETS: { fetch(req: Request): Promise<Response> };
}

export const LIMITS = {
  /** rounds per upload request */
  batch: 100,
  /** gzipped bytes per round */
  roundBytes: 96 * 1024,
  /** request body */
  body: 4 * 1024 * 1024,
  /** gzipped profile (settings, policies, imports) */
  profileBytes: 256 * 1024,
  /** rounds a user may upload per day (a very heavy day is ~200) */
  roundsPerDay: 3000,
  /** new sync codes per IP per day */
  signupsPerDay: 20,
  /** rounds per download page */
  page: 200,
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (status: number, error: string) => json({ error }, status);

function hex(bytes: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomHex(n: number): string {
  return hex(crypto.getRandomValues(new Uint8Array(n)));
}
async function sha256(s: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}
export function b64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function bytesToB64(b: Uint8Array | ArrayBuffer): string {
  const u = new Uint8Array(b);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
const today = () => new Date().toISOString().slice(0, 10);
const isGzip = (b: Uint8Array) => b.length > 18 && b[0] === 0x1f && b[1] === 0x8b;

/** Upload item: one round, gzipped JSON, plus a few plain columns for aggregate queries. */
export interface RoundUpload {
  id: number;
  ts: number;
  date: string;
  kind: string;
  purpose: string;
  wpm: number;
  acc: number;
  ms: number;
  v: string;
  data: string;
}

/** Why an upload item is rejected, or null. */
export function badRound(r: RoundUpload): string | null {
  if (!Number.isInteger(r.id) || r.id <= 0) return "id";
  if (!Number.isFinite(r.ts) || !/^\d{4}-\d{2}-\d{2}$/.test(String(r.date))) return "ts/date";
  if (!/^[a-z-]{1,20}$/.test(String(r.kind)) || !/^[a-z-]{1,20}$/.test(String(r.purpose))) return "kind";
  if (typeof r.data !== "string" || r.data.length > (LIMITS.roundBytes * 4) / 3 + 8) return "size";
  return null;
}

async function auth(req: Request, env: Env): Promise<string | null> {
  const m = /^Bearer ([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  const row = await env.DB.prepare("SELECT token_hash FROM users WHERE id = ?").bind(m[1]).first<{ token_hash: string }>();
  return row && row.token_hash === (await sha256(m[2])) ? m[1] : null;
}

async function readBody(req: Request): Promise<unknown> {
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > LIMITS.body) throw new Error("too large");
  const text = await req.text();
  if (text.length > LIMITS.body) throw new Error("too large");
  return JSON.parse(text);
}

async function api(req: Request, env: Env, path: string): Promise<Response> {
  const method = req.method;
  // Same-origin only (the app itself); blocks other sites from scripting the API.
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin) return fail(403, "origin");

  if (path === "/api/user" && method === "POST") {
    const ip = await sha256("ip:" + (req.headers.get("cf-connecting-ip") ?? "?"));
    const day = today();
    const used = await env.DB.prepare("SELECT n FROM signups WHERE ip_hash = ? AND day = ?").bind(ip, day).first<{ n: number }>();
    if ((used?.n ?? 0) >= LIMITS.signupsPerDay) return fail(429, "too many new sync codes today");
    const id = randomHex(16);
    const token = randomHex(32);
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, token_hash, created_at, last_seen) VALUES (?, ?, ?, ?)").bind(id, await sha256(token), now, now),
      env.DB.prepare("INSERT INTO signups (ip_hash, day, n) VALUES (?, ?, 1) ON CONFLICT(ip_hash, day) DO UPDATE SET n = n + 1").bind(ip, day),
    ]);
    return json({ id, token });
  }

  if (path === "/api/stats" && method === "GET") {
    const r = await env.DB.prepare("SELECT SUM(last_seen > ?) AS active, COALESCE(SUM(rounds), 0) AS n, COALESCE(SUM(typed_ms), 0) AS ms FROM users")
      .bind(Date.now() - 30 * 86_400_000)
      .first<{ active: number; n: number; ms: number }>();
    return json({ activeTypists30d: r?.active ?? 0, rounds: r?.n ?? 0, hours: Math.round((r?.ms ?? 0) / 3.6e6) });
  }

  const user = await auth(req, env);
  if (!user) return fail(401, "unknown sync code");

  if (path === "/api/rounds" && method === "POST") {
    let body: { rounds?: RoundUpload[]; version?: string };
    try {
      body = (await readBody(req)) as typeof body;
    } catch {
      return fail(400, "bad body");
    }
    const rounds = Array.isArray(body.rounds) ? body.rounds.slice(0, LIMITS.batch) : [];
    const day = today();
    const used = await env.DB.prepare("SELECT n FROM usage WHERE user_id = ? AND day = ?").bind(user, day).first<{ n: number }>();
    if ((used?.n ?? 0) + rounds.length > LIMITS.roundsPerDay) return fail(429, "daily upload limit reached");
    const stmts: D1Prepared[] = [];
    const accepted: RoundUpload[] = [];
    let rejected = 0;
    for (const r of rounds) {
      const bytes = badRound(r) ? null : b64ToBytes(r.data);
      if (!bytes || !isGzip(bytes) || bytes.length > LIMITS.roundBytes) {
        rejected++;
        continue;
      }
      accepted.push(r);
      stmts.push(
        env.DB.prepare(
          "INSERT INTO rounds (user_id, client_id, ts, date, kind, purpose, wpm, acc, duration_ms, app_version, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, client_id) DO NOTHING",
        ).bind(user, r.id, Math.round(r.ts), r.date, r.kind, r.purpose, +r.wpm || 0, +r.acc || 0, Math.round(+r.ms || 0), String(r.v ?? "").slice(0, 16), bytes),
      );
    }
    const results = stmts.length ? ((await env.DB.batch(stmts)) as { meta?: { changes?: number } }[]) : [];
    // Rounds already stored (a retry) don't count twice.
    const isNew = results.map((r) => (r.meta?.changes ?? 0) > 0);
    const fresh = isNew.filter(Boolean).length;
    const freshMs = accepted.reduce((a, r, i) => a + (isNew[i] ? Math.round(+r.ms || 0) : 0), 0);
    const row = await env.DB.prepare(
      "UPDATE users SET last_seen = ?, app_version = ?, rounds = rounds + ?, typed_ms = typed_ms + ? WHERE id = ? RETURNING rounds",
    )
      .bind(Date.now(), String(body.version ?? "").slice(0, 16), fresh, freshMs, user)
      .first<{ rounds: number }>();
    await env.DB.prepare("INSERT INTO usage (user_id, day, n) VALUES (?, ?, ?) ON CONFLICT(user_id, day) DO UPDATE SET n = n + ?").bind(user, day, rounds.length, rounds.length).run();
    return json({ stored: fresh, rejected, total: row?.rounds ?? 0 });
  }

  if (path === "/api/rounds" && method === "GET") {
    const after = Math.max(0, Number(new URL(req.url).searchParams.get("after") ?? 0) || 0);
    const rows = await env.DB.prepare("SELECT client_id, data FROM rounds WHERE user_id = ? AND client_id > ? ORDER BY client_id LIMIT ?")
      .bind(user, after, LIMITS.page)
      .all<{ client_id: number; data: ArrayBuffer }>();
    return json({ rounds: rows.results.map((r) => ({ id: r.client_id, data: bytesToB64(r.data) })), more: rows.results.length === LIMITS.page });
  }

  if (path === "/api/profile" && method === "PUT") {
    let body: { data?: string };
    try {
      body = (await readBody(req)) as typeof body;
    } catch {
      return fail(400, "bad body");
    }
    const bytes = typeof body.data === "string" ? b64ToBytes(body.data) : null;
    if (!bytes || !isGzip(bytes) || bytes.length > LIMITS.profileBytes) return fail(400, "bad profile");
    await env.DB.prepare("UPDATE users SET profile = ?, last_seen = ? WHERE id = ?").bind(bytes, Date.now(), user).run();
    return json({ ok: true });
  }

  if (path === "/api/profile" && method === "GET") {
    const row = await env.DB.prepare("SELECT profile FROM users WHERE id = ?").bind(user).first<{ profile: ArrayBuffer | null }>();
    const count = await env.DB.prepare("SELECT rounds FROM users WHERE id = ?").bind(user).first<{ rounds: number }>();
    return json({ data: row?.profile ? bytesToB64(row.profile) : null, rounds: count?.rounds ?? 0 });
  }

  if (path === "/api/user" && method === "DELETE") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM rounds WHERE user_id = ?").bind(user),
      env.DB.prepare("DELETE FROM usage WHERE user_id = ?").bind(user),
      env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user),
    ]);
    return json({ deleted: true });
  }

  return fail(404, "not found");
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/api/")) {
      try {
        return await api(req, env, path);
      } catch (e) {
        console.error(e);
        return fail(500, "server error");
      }
    }
    return env.ASSETS.fetch(req);
  },
};
