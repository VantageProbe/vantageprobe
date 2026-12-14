-- A test started with Run now can be given its own time limit (a slow flow, a first try at a new check), longer or shorter than the
-- check's. NULL: the check's own. The lease and the agent use it in place of checks.timeout_seconds for that run only.
ALTER TABLE jobs ADD COLUMN timeout_seconds integer CHECK (timeout_seconds BETWEEN 1 AND 1800);
