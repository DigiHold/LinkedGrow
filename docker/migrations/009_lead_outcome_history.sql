-- One row per outcome change. A recording date is not a meeting or sale date.
CREATE TABLE agent_lead_outcomes (id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, lead_id TEXT NOT NULL REFERENCES agent_leads(id) ON DELETE CASCADE, outcome TEXT NOT NULL, recorded_at INTEGER);
CREATE INDEX idx_lead_outcomes_agent ON agent_lead_outcomes(workspace_id, agent_id, id);
CREATE INDEX idx_lead_outcomes_lead ON agent_lead_outcomes(lead_id);
-- Earlier choices were overwritten, so a lead marked before this starts from its latest one.
INSERT INTO agent_lead_outcomes (workspace_id, agent_id, lead_id, outcome, recorded_at) SELECT workspace_id, agent_id, id, outcome, outcome_at FROM agent_leads WHERE agent_id IS NOT NULL AND outcome IS NOT NULL ORDER BY outcome_at, id;
-- The history is written in the same statement as the lead, whichever path changes the outcome.
CREATE TRIGGER lead_outcome_changed AFTER UPDATE OF outcome ON agent_leads WHEN NEW.agent_id IS NOT NULL AND NEW.outcome IS NOT NULL AND NEW.outcome IS NOT OLD.outcome BEGIN INSERT INTO agent_lead_outcomes (workspace_id, agent_id, lead_id, outcome, recorded_at) VALUES (NEW.workspace_id, NEW.agent_id, NEW.id, NEW.outcome, NEW.outcome_at); END;
