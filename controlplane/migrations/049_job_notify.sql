-- Tell waiting agents the moment a job is queued for them.
--
-- An agent long-polls for work. Until now the control plane looked for a job for each waiting agent once a second, so a fleet of 1000
-- agents cost 1000 idle queries a second. Now each waiting request sleeps until Postgres says a job was queued for that agent (and
-- looks again every 10 seconds as a safety net), so an idle fleet costs almost nothing and a queued run starts at once, whichever
-- replica the agent is connected to. The notification carries only agent ids, split so one message stays under Postgres' size limit.
CREATE FUNCTION jobs_notify() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    r     record;
    chunk text := '';
BEGIN
    FOR r IN SELECT DISTINCT agent_id FROM new_jobs WHERE status = 'pending' LOOP
        IF length(chunk) + 37 > 7000 THEN PERFORM pg_notify('vantageprobe_jobs', chunk); chunk := ''; END IF;
        chunk := chunk || r.agent_id::text || ',';
    END LOOP;
    IF chunk <> '' THEN PERFORM pg_notify('vantageprobe_jobs', chunk); END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER jobs_notify AFTER INSERT ON jobs REFERENCING NEW TABLE AS new_jobs FOR EACH STATEMENT EXECUTE FUNCTION jobs_notify();

-- Clearing out finished jobs (hourly, by age) reads only the finished ones, in time order, however large the table has grown.
CREATE INDEX jobs_finished ON jobs (finished_at) WHERE status IN ('done', 'expired');
