-- What the stored evidence is made of, by kind (video, trace, screenshot, report viewer, ...), and how much of it is the same file
-- stored again in another run. Rewritten by the retention pass every few hours; one row per kind for the whole site.
CREATE TABLE storage_kinds (
    kind      text        PRIMARY KEY,
    bytes     bigint      NOT NULL,
    files     int         NOT NULL,
    dup_bytes bigint      NOT NULL DEFAULT 0,
    taken_at  timestamptz NOT NULL DEFAULT now()
);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON storage_kinds TO vantageprobe_app;
  END IF;
END
$mig$;
