-- What the agent's browser reports back about steps the editor asked it to try (Run this step, Run from here) and about targets it was asked to look at (how many
-- elements each finds, highlighted on the page). The newest few hundred are kept; they are gone with the session.
ALTER TABLE record_sessions ADD COLUMN results jsonb NOT NULL DEFAULT '[]';
