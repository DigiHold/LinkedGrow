-- Keep commenting off for existing agents as well as new ones.
ALTER TABLE agents ADD COLUMN comment_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN comment_facts TEXT;
