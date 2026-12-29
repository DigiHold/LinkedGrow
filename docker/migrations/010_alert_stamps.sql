-- The alert pass stamps what it has already emailed about. The schema has had
-- both columns since 2026-09-09 and no migration ever created them, so the pass
-- failed on every self hosted instance.
ALTER TABLE linkedin_accounts ADD COLUMN challenge_notified_at INTEGER;
ALTER TABLE posts ADD COLUMN failure_notified_at INTEGER;
