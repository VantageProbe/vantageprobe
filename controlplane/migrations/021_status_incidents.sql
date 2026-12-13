-- Incidents written by people, shown on a status page with a timeline of updates.
CREATE TABLE status_incidents (
    id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id     uuid        NOT NULL REFERENCES status_pages (id) ON DELETE CASCADE,
    title       text        NOT NULL,
    impact      text        NOT NULL CHECK (impact IN ('none', 'minor', 'major')),
    status      text        NOT NULL CHECK (status IN ('investigating', 'identified', 'monitoring', 'resolved')),
    created_by  text        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz
);
CREATE INDEX status_incidents_page ON status_incidents (page_id, created_at DESC);

CREATE TABLE status_incident_updates (
    id          bigserial   PRIMARY KEY,
    incident_id uuid        NOT NULL REFERENCES status_incidents (id) ON DELETE CASCADE,
    status      text        NOT NULL,
    body        text        NOT NULL,
    created_by  text        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX status_incident_updates_inc ON status_incident_updates (incident_id, created_at);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON status_incidents, status_incident_updates TO vantageprobe_app;
    GRANT USAGE, SELECT ON SEQUENCE status_incident_updates_id_seq TO vantageprobe_app;
    ALTER TABLE status_incidents ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON status_incidents TO vantageprobe_app USING (EXISTS (SELECT 1 FROM status_pages p WHERE p.id = status_incidents.page_id)) WITH CHECK (EXISTS (SELECT 1 FROM status_pages p WHERE p.id = status_incidents.page_id));
    ALTER TABLE status_incident_updates ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON status_incident_updates TO vantageprobe_app USING (EXISTS (SELECT 1 FROM status_incidents i WHERE i.id = status_incident_updates.incident_id)) WITH CHECK (EXISTS (SELECT 1 FROM status_incidents i WHERE i.id = status_incident_updates.incident_id));
  END IF;
END
$mig$;
