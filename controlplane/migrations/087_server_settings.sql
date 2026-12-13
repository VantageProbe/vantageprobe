-- Settings of the whole installation that can be changed in the interface instead of the environment. An environment variable that is set always wins.
CREATE TABLE server_settings (
    key        text        PRIMARY KEY,
    value      text        NOT NULL,
    updated_by text        NOT NULL DEFAULT '',
    updated_at timestamptz NOT NULL DEFAULT now()
);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON server_settings TO vantageprobe_app;
  END IF;
END
$mig$;
