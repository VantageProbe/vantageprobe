-- The audit log records who did what to which thing, what changed field by field, from where, and whether it was allowed. Every row is
-- chained to the one before it by a hash, so a row that is edited or removed later breaks the chain and the verification says where.
ALTER TABLE audit_log
  ADD COLUMN actor_type    text NOT NULL DEFAULT 'user',      -- user | token | scim | sso | system | anonymous
  ADD COLUMN outcome       text NOT NULL DEFAULT 'success',   -- success | denied | failed
  ADD COLUMN resource_type text,
  ADD COLUMN resource_id   text,
  ADD COLUMN resource_name text,
  ADD COLUMN changes       jsonb,                              -- [{ "field": "interval_seconds", "from": 60, "to": 30 }]
  ADD COLUMN before        jsonb,
  ADD COLUMN after         jsonb,
  ADD COLUMN submitted     jsonb,                              -- the form or API body as received, secrets removed
  ADD COLUMN method        text,
  ADD COLUMN path          text,
  ADD COLUMN status        int,
  ADD COLUMN request_id    text,
  ADD COLUMN user_agent    text,
  ADD COLUMN prev_hash     text,
  ADD COLUMN hash          text;
CREATE INDEX audit_resource ON audit_log (org_id, resource_type, resource_id, id DESC);
CREATE INDEX audit_actor    ON audit_log (org_id, actor, id DESC);
