-- The tools an agent's product can stand in for, as JSON. Empty keeps every message as it was.
ALTER TABLE agents ADD COLUMN replaced_tools TEXT;
