CREATE TABLE IF NOT EXISTS demo_windows (
  device TEXT PRIMARY KEY NOT NULL,
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at > 0)
);
