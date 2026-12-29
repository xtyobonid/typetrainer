import type { RoundRecord } from "./types";

const DB_NAME = "typing-trainer";
const DB_VERSION = 2;

/** "snapshots" is derived data (rebuilt from the raw log), so it is never exported. */
export type Store = "rounds" | "kv" | "policies" | "external" | "snapshots";

/** kv keys that must never leave the machine via export. */
/** never exported or uploaded, and kept when a backup is restored */
export const PRIVATE_KEYS = new Set(["aiSettings", "cloud"]);

/** kv keys holding models derived from the raw log: rebuilt, never exported or restored. */
export const DERIVED_KEYS = new Set(["learner", "projector"]);

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export class DB {
  private constructor(private db: IDBDatabase) {}

  static async open(): Promise<DB> {
    const open = indexedDB.open(DB_NAME, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("rounds")) {
        const s = db.createObjectStore("rounds", { keyPath: "id", autoIncrement: true });
        s.createIndex("date", "date");
        s.createIndex("purpose", "purpose");
      }
      if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
      if (!db.objectStoreNames.contains("policies")) db.createObjectStore("policies", { keyPath: "id" });
      if (!db.objectStoreNames.contains("external")) db.createObjectStore("external", { keyPath: "id", autoIncrement: true });
      if (!db.objectStoreNames.contains("snapshots")) db.createObjectStore("snapshots", { keyPath: "date" });
    };
    open.onblocked = () => alert("typetrainer is open in another tab with an older version. Close that tab to continue.");
    const db = await req(open);
    // Let a newer version in another tab upgrade the schema.
    db.onversionchange = () => db.close();
    // Ask the browser not to evict our data under storage pressure.
    navigator.storage?.persist?.().catch(() => undefined);
    return new DB(db);
  }

  async addRound(r: RoundRecord): Promise<number> {
    const tx = this.db.transaction("rounds", "readwrite");
    const id = (await req(tx.objectStore("rounds").add(r))) as number;
    await done(tx);
    return id;
  }

  async all<T>(store: Store): Promise<T[]> {
    const tx = this.db.transaction(store, "readonly");
    return req(tx.objectStore(store).getAll()) as Promise<T[]>;
  }

  async count(store: Store): Promise<number> {
    const tx = this.db.transaction(store, "readonly");
    return req(tx.objectStore(store).count());
  }

  async roundsAfter(id: number): Promise<RoundRecord[]> {
    const tx = this.db.transaction("rounds", "readonly");
    return req(tx.objectStore("rounds").getAll(IDBKeyRange.lowerBound(id, true))) as Promise<RoundRecord[]>;
  }

  async roundsByDate(date: string): Promise<RoundRecord[]> {
    const tx = this.db.transaction("rounds", "readonly");
    return req(tx.objectStore("rounds").index("date").getAll(date)) as Promise<RoundRecord[]>;
  }

  async roundsByPurpose(purpose: string): Promise<RoundRecord[]> {
    const tx = this.db.transaction("rounds", "readonly");
    return req(tx.objectStore("rounds").index("purpose").getAll(purpose)) as Promise<RoundRecord[]>;
  }

  async get<T>(key: string): Promise<T | undefined> {
    const tx = this.db.transaction("kv", "readonly");
    return req(tx.objectStore("kv").get(key)) as Promise<T | undefined>;
  }

  async set(key: string, value: unknown): Promise<void> {
    const tx = this.db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(value, key);
    await done(tx);
  }

  async put(store: "policies" | "external" | "snapshots", value: unknown): Promise<void> {
    const tx = this.db.transaction(store, "readwrite");
    tx.objectStore(store).put(value);
    await done(tx);
  }

  async putMany(store: "snapshots", values: unknown[]): Promise<void> {
    const tx = this.db.transaction(store, "readwrite");
    for (const v of values) tx.objectStore(store).put(v);
    await done(tx);
  }

  async addMany(store: "external", values: unknown[]): Promise<void> {
    const tx = this.db.transaction(store, "readwrite");
    for (const v of values) tx.objectStore(store).add(v);
    await done(tx);
  }

  async clear(store: Store): Promise<void> {
    const tx = this.db.transaction(store, "readwrite");
    tx.objectStore(store).clear();
    await done(tx);
  }

  /**
   * Replace everything from a backup in a single transaction (all-or-nothing).
   * The model cache and snapshots are dropped so they are rebuilt from the
   * restored raw log; private keys on this machine are preserved.
   */
  async restore(dump: { rounds: unknown[]; policies: unknown[]; external: unknown[]; kvEntries: [string, unknown][] }): Promise<void> {
    const keep = await this.kvEntries().then((e) => e.filter(([k]) => PRIVATE_KEYS.has(k)));
    const stores: Store[] = ["rounds", "kv", "policies", "external", "snapshots"];
    const tx = this.db.transaction(stores, "readwrite");
    for (const s of stores) tx.objectStore(s).clear();
    for (const r of dump.rounds) tx.objectStore("rounds").put(r);
    for (const p of dump.policies) tx.objectStore("policies").put(p);
    for (const e of dump.external) tx.objectStore("external").put(e);
    for (const [k, v] of dump.kvEntries) if (!DERIVED_KEYS.has(k) && !PRIVATE_KEYS.has(k)) tx.objectStore("kv").put(v, k);
    for (const [k, v] of keep) tx.objectStore("kv").put(v, k);
    await done(tx);
  }

  async kvEntries(): Promise<[string, unknown][]> {
    const tx = this.db.transaction("kv", "readonly");
    const store = tx.objectStore("kv");
    const [keys, values] = await Promise.all([req(store.getAllKeys()), req(store.getAll())]);
    return keys.map((k, i) => [String(k), values[i]]);
  }
}
