-- 011_sandbox_pins.sql
-- Shared cross-replica active-use pins for interactive/SDK/background sandbox operations.
-- Prevents another gateway replica from pausing or LRU-evicting a sandbox while an
-- operation is actively running on this replica; expires automatically if a pod crashes.

CREATE TABLE IF NOT EXISTS ac_sandbox_pins (
  pin_id TEXT PRIMARY KEY,
  sandbox_id TEXT NOT NULL,
  expires_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sandbox_pins_sandbox
  ON ac_sandbox_pins (sandbox_id, expires_ms);

CREATE INDEX IF NOT EXISTS idx_sandbox_pins_expires
  ON ac_sandbox_pins (expires_ms);
