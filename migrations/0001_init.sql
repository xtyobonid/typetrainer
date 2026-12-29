-- Sync storage for the hosted version (Cloudflare D1).
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,            -- random, public half of the sync code
  token_hash TEXT NOT NULL,       -- sha-256 of the secret half
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  app_version TEXT,
  profile BLOB                    -- gzipped settings, policies and imports (never the AI key)
);

CREATE TABLE IF NOT EXISTS rounds (
  user_id TEXT NOT NULL,
  client_id INTEGER NOT NULL,     -- the round's id in the browser's own database
  ts INTEGER NOT NULL,
  date TEXT NOT NULL,
  kind TEXT NOT NULL,
  purpose TEXT NOT NULL,
  wpm REAL,
  acc REAL,
  duration_ms INTEGER,
  app_version TEXT,
  data BLOB NOT NULL,             -- gzipped round record, keystrokes included
  PRIMARY KEY (user_id, client_id)
);
CREATE INDEX IF NOT EXISTS rounds_date ON rounds (date);

CREATE TABLE IF NOT EXISTS usage (user_id TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (user_id, day));
CREATE TABLE IF NOT EXISTS signups (ip_hash TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (ip_hash, day));
