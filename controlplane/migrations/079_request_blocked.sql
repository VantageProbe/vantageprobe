-- How long a request waited before it could start (the browser's queue and connection limit), measured apart from the connection itself.
ALTER TABLE run_requests ADD COLUMN IF NOT EXISTS blocked_ms int4;
