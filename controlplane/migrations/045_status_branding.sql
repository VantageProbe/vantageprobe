-- Status pages: their own domain, a look of their own, and the alert channels an incident is also sent to.
ALTER TABLE status_pages ADD COLUMN custom_domain text UNIQUE CHECK (custom_domain IS NULL OR custom_domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$');
ALTER TABLE status_pages ADD COLUMN accent       text CHECK (accent IS NULL OR accent ~ '^#[0-9a-f]{6}$');
ALTER TABLE status_pages ADD COLUMN footer       text NOT NULL DEFAULT '';
ALTER TABLE status_pages ADD COLUMN home_url     text NOT NULL DEFAULT '';
ALTER TABLE status_pages ADD COLUMN logo         bytea;
ALTER TABLE status_pages ADD COLUMN logo_type    text CHECK (logo_type IS NULL OR logo_type IN ('image/png', 'image/jpeg'));

CREATE TABLE status_page_channels (
    page_id    uuid NOT NULL REFERENCES status_pages (id) ON DELETE CASCADE,
    channel_id uuid NOT NULL REFERENCES alert_channels (id) ON DELETE CASCADE,
    PRIMARY KEY (page_id, channel_id)
);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON status_page_channels TO vantageprobe_app;
    ALTER TABLE status_page_channels ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON status_page_channels TO vantageprobe_app
      USING (EXISTS (SELECT 1 FROM status_pages p WHERE p.id = status_page_channels.page_id) AND EXISTS (SELECT 1 FROM alert_channels c WHERE c.id = status_page_channels.channel_id))
      WITH CHECK (EXISTS (SELECT 1 FROM status_pages p WHERE p.id = status_page_channels.page_id) AND EXISTS (SELECT 1 FROM alert_channels c WHERE c.id = status_page_channels.channel_id));
  END IF;
END
$mig$;
