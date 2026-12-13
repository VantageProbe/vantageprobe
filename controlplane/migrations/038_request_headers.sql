-- Request and response headers of a browser run's requests, for runs a person watched and checks that opt in. Credentials are redacted
-- on the agent and again on the way in; only the names of sensitive headers are kept.
ALTER TABLE run_requests ADD COLUMN req_headers jsonb;
ALTER TABLE run_requests ADD COLUMN res_headers jsonb;
