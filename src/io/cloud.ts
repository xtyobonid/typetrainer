import type { DB } from "../core/db";
import { DERIVED_KEYS, PRIVATE_KEYS } from "../core/db";
import { APP_VERSION, type RoundRecord } from "../core/types";

/** Built for the website (npm run build:web): progress is synced to the site's database. */
export const CLOUD = import.meta.env.VITE_CLOUD === "1";

/** Settings that stay in this browser: personal text and anything secret. */
const LOCAL_ONLY = new Set(["customTexts", "lastBackup"]);
/** Bookkeeping that changes every round and isn't worth restoring (keeps profile uploads rare). */
const VOLATILE = new Set(["cardState", "assess", "aiPool", "aiUsage", "coachNote"]);

export interface CloudState {
  id: string;
  token: string;
  enabled: boolean;
  /** highest local round id already handled (uploaded or deliberately skipped) */
  lastId: number;
  profileHash: string;
  lastSyncAt: number;
  /** rounds stored online after the last sync */
  stored: number;
  error: string;
  /** the first-visit notice was dismissed */
  noticed: boolean;
}

const blank = (): CloudState => ({ id: "", token: "", enabled: true, lastId: 0, profileHash: "", lastSyncAt: 0, stored: 0, error: "", noticed: false });

async function gzipB64(text: string): Promise<string> {
  const buf = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const u = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
async function gunzipB64(b64: string): Promise<string> {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}
function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36) + ":" + s.length;
}

/** Rounds typed from the user's own pasted texts contain that text, so they stay local. */
export function uploadable(r: RoundRecord): boolean {
  return !r.sources.includes("custom");
}

/** Parse a sync code ("<32 hex>.<64 hex>", spaces and case ignored). */
export function parseCode(code: string): { id: string; token: string } | null {
  const m = /^([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(code.trim().toLowerCase().replace(/\s+/g, ""));
  return m ? { id: m[1], token: m[2] } : null;
}

export class Cloud {
  state: CloudState = blank();
  private timer: ReturnType<typeof setTimeout> | null = null;
  onChange: () => void = () => undefined;

  constructor(private db: DB) {}

  async load(): Promise<void> {
    this.state = { ...blank(), ...((await this.db.get<CloudState>("cloud")) ?? {}) };
  }

  get code(): string {
    return this.state.id ? `${this.state.id}.${this.state.token}` : "";
  }

  private async save(): Promise<void> {
    await this.db.set("cloud", this.state);
    this.onChange();
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const r = await fetch(path, {
      method,
      headers: { "content-type": "application/json", ...(this.state.id ? { authorization: `Bearer ${this.code}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    if (!r.ok) throw new Error(j.error ?? `server ${r.status}`);
    return j;
  }

  /** Upload soon (debounced): rounds are batched so a session costs few requests. */
  schedule(delayMs = 8000): void {
    if (!CLOUD || !this.state.enabled) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.sync(), delayMs);
  }

  /** Upload everything not yet online. Concurrent calls share one run, plus one follow-up. */
  sync(): Promise<void> {
    if (!CLOUD || !this.state.enabled) return Promise.resolve();
    if (this.running) {
      this.again ??= this.running.then(() => {
        this.again = null;
        return this.sync();
      });
      return this.again;
    }
    this.running = this.run().finally(() => (this.running = null));
    return this.running;
  }

  private running: Promise<void> | null = null;
  private again: Promise<void> | null = null;

  private async run(): Promise<void> {
    try {
      if (!this.state.id) {
        const u = (await this.call("POST", "/api/user")) as { id: string; token: string };
        this.state.id = u.id;
        this.state.token = u.token;
        await this.save();
      }
      for (;;) {
        const rest = (await this.db.roundsAfter(this.state.lastId)).sort((a, b) => (a.id ?? 0) - (b.id ?? 0)).slice(0, 100);
        if (!rest.length) break;
        const rounds = [];
        for (const r of rest.filter(uploadable)) {
          rounds.push({
            id: r.id,
            ts: r.ts,
            date: r.date,
            kind: r.kind,
            purpose: r.purpose,
            wpm: r.summary.wpm,
            acc: r.summary.acc,
            ms: r.summary.durationMs,
            v: r.appVersion ?? "",
            data: await gzipB64(JSON.stringify(r)),
          });
        }
        if (rounds.length) {
          const res = (await this.call("POST", "/api/rounds", { rounds, version: APP_VERSION })) as { total: number };
          this.state.stored = res.total;
        }
        this.state.lastId = rest.at(-1)!.id ?? this.state.lastId;
        await this.save();
      }
      const profile = await this.profile();
      const h = hash(profile);
      if (h !== this.state.profileHash) {
        await this.call("PUT", "/api/profile", { data: await gzipB64(profile) });
        this.state.profileHash = h;
      }
      this.state.lastSyncAt = Date.now();
      this.state.error = "";
    } catch (e) {
      this.state.error = (e as Error).message;
      this.schedule(60_000); // try again later
    } finally {
      await this.save();
    }
  }

  private async profile(): Promise<string> {
    const kv = (await this.db.kvEntries()).filter(([k]) => !PRIVATE_KEYS.has(k) && !DERIVED_KEYS.has(k) && !LOCAL_ONLY.has(k) && !VOLATILE.has(k));
    return JSON.stringify({ policies: await this.db.all("policies"), external: await this.db.all("external"), kvEntries: kv });
  }

  async setEnabled(on: boolean): Promise<void> {
    this.state.enabled = on;
    await this.save();
    if (on) void this.sync();
  }

  async dismissNotice(): Promise<void> {
    this.state.noticed = true;
    await this.save();
  }

  /** Delete everything stored online and forget the sync code (local data stays). */
  async deleteOnline(): Promise<void> {
    if (this.state.id) await this.call("DELETE", "/api/user");
    this.state = { ...blank(), enabled: false, noticed: true };
    await this.save();
  }

  /**
   * Replace this browser's data with what is stored under a sync code (e.g. on a new
   * device). Returns the number of rounds restored; the caller reloads the page.
   */
  async restore(code: string, progress: (msg: string) => void = () => undefined): Promise<number> {
    const creds = parseCode(code);
    if (!creds) throw new Error("that doesn't look like a sync code");
    const prev = this.state;
    this.state = { ...blank(), ...creds, noticed: true };
    try {
      const p = (await this.call("GET", "/api/profile")) as { data: string | null; rounds: number };
      const profile = p.data ? (JSON.parse(await gunzipB64(p.data)) as { policies: unknown[]; external: unknown[]; kvEntries: [string, unknown][] }) : { policies: [], external: [], kvEntries: [] };
      const rounds: RoundRecord[] = [];
      let after = 0;
      for (;;) {
        progress(`downloading rounds… ${rounds.length} of ${p.rounds}`);
        const page = (await this.call("GET", `/api/rounds?after=${after}`)) as { rounds: { id: number; data: string }[]; more: boolean };
        for (const r of page.rounds) rounds.push(JSON.parse(await gunzipB64(r.data)) as RoundRecord);
        if (!page.rounds.length) break;
        after = page.rounds.at(-1)!.id;
        if (!page.more) break;
      }
      await this.db.restore({ rounds, ...profile });
      this.state.lastId = rounds.reduce((m, r) => Math.max(m, r.id ?? 0), 0);
      this.state.stored = rounds.length;
      await this.save();
      return rounds.length;
    } catch (e) {
      this.state = prev;
      throw e;
    }
  }
}
