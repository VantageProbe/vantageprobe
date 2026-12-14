-- Things the first start did once and must not do again (for example, set up monitoring of VantageProbe itself), so that deleting what it made is final.
CREATE TABLE install_flags (
    name text        PRIMARY KEY,
    at   timestamptz NOT NULL DEFAULT now()
);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON install_flags TO vantageprobe_app;
  END IF;
END
$mig$;
