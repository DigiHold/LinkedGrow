-- The remote login window: an account can be signed in by its owner on
-- LinkedIn's own page, streamed from the worker's Chrome, with no password
-- stored anywhere (src/lib/remote-login.ts).
ALTER TABLE linkedin_accounts ADD COLUMN login_method TEXT NOT NULL DEFAULT 'password';

CREATE TABLE IF NOT EXISTS remote_logins (
  id TEXT PRIMARY KEY,
  linkedin_account_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting',
  message TEXT,
  frame TEXT,
  frame_seq INTEGER NOT NULL DEFAULT 0,
  frame_width INTEGER,
  frame_height INTEGER,
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_remote_logins_account ON remote_logins(linkedin_account_id, status);
-- One open window per account, whatever reaches the table: two Chrome sessions
-- on one LinkedIn account read as a stolen session (openWindowFor).
CREATE UNIQUE INDEX IF NOT EXISTS uq_remote_logins_open ON remote_logins(linkedin_account_id) WHERE status IN ('waiting', 'live');
-- The worker's sweep and its waiting list read by state and end.
CREATE INDEX IF NOT EXISTS idx_remote_logins_status_expires ON remote_logins(status, expires_at);

CREATE TABLE IF NOT EXISTS remote_login_inputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  login_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  x INTEGER,
  y INTEGER,
  text TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_remote_login_inputs_login ON remote_login_inputs(login_id, id);
