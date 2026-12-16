import { DERIVED_KEYS, PRIVATE_KEYS, type DB } from "../core/db";
import { localDate } from "../core/types";

export interface BackupInfo {
  date: string;
  at: number;
  bytes: number;
  file: string;
}

/** Full export: raw log + policies + imports + settings (private keys excluded). */
export async function buildDump(db: DB) {
  return {
    format: "typing-trainer-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    rounds: await db.all("rounds"),
    policies: await db.all("policies"),
    external: await db.all("external"),
    kvEntries: (await db.kvEntries()).filter(([k]) => !PRIVATE_KEYS.has(k) && !DERIVED_KEYS.has(k)),
  };
}

async function gzip(parts: string[]): Promise<Blob> {
  const stream = new Blob(parts).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).blob();
}

/**
 * Same content as buildDump, serialised in small chunks with yields in
 * between so a large history never freezes typing for a noticeable moment.
 */
async function dumpParts(db: DB): Promise<string[]> {
  const d = await buildDump(db);
  const { rounds, ...rest } = d;
  const head = JSON.stringify(rest);
  const parts: string[] = [head.slice(0, -1), ',"rounds":['];
  for (let i = 0; i < rounds.length; i += 200) {
    parts.push((i ? "," : "") + rounds.slice(i, i + 200).map((r) => JSON.stringify(r)).join(","));
    await new Promise((r) => setTimeout(r, 0));
  }
  parts.push("]}");
  return parts;
}

/** Reads a backup file, transparently un-gzipping `.gz` files. */
export async function readBackupFile(file: File): Promise<string> {
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  if (head[0] === 0x1f && head[1] === 0x8b) {
    return new Response(file.stream().pipeThrough(new DecompressionStream("gzip"))).text();
  }
  return file.text();
}

/**
 * Once a day, send a compressed backup to the local server, which writes it to
 * <project>/backups. Silent no-op when the server has no backup endpoint.
 */
export async function autoBackup(db: DB, force = false): Promise<BackupInfo | null> {
  const today = localDate();
  const last = await db.get<BackupInfo>("lastBackup");
  if (!force && last?.date === today) return null;
  if ((await db.count("rounds")) === 0) return null;
  const body = await gzip(await dumpParts(db));
  const r = await fetch(`/api/backup?date=${today}`, {
    method: "POST",
    body,
    headers: { "content-type": "application/gzip", "x-typetrainer-backup": "1" },
  });
  if (!r.ok) throw new Error(`backup endpoint ${r.status}`);
  const j = (await r.json()) as { file: string; bytes: number };
  const info: BackupInfo = { date: today, at: Date.now(), bytes: j.bytes, file: j.file };
  await db.set("lastBackup", info);
  return info;
}
