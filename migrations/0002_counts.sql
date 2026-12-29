-- Per-user counters, so syncs and stats never scan the rounds table (D1 bills rows read).
ALTER TABLE users ADD COLUMN rounds INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN typed_ms INTEGER NOT NULL DEFAULT 0;
UPDATE users SET rounds = (SELECT COUNT(*) FROM rounds WHERE rounds.user_id = users.id), typed_ms = (SELECT COALESCE(SUM(duration_ms), 0) FROM rounds WHERE rounds.user_id = users.id);
