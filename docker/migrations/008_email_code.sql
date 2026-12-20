-- The code a new account confirms its email address with on the hosted service.
ALTER TABLE users ADD COLUMN email_code_hash TEXT;
ALTER TABLE users ADD COLUMN email_code_expires_at INTEGER;
ALTER TABLE users ADD COLUMN email_code_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN email_code_sent_at INTEGER;
