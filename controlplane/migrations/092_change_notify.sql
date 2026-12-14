-- Tell open pages the moment something they show has changed, instead of each page asking every few seconds.
--
-- A new result, an alert that starts or stops, a run that is picked up or finishes: Postgres sends one notification per team and kind with
-- the checks it was about, and each replica's one listening connection passes "something changed" to the pages that team has open (see
-- src/changehub.ts and /ui/events). The pages still ask now and then on their own, so a lost notification costs a delay, never a missed change.
-- Payload: <org id>|<kind>|<check id>,<check id>,... with kind r (results), a (alerts), j (runs started or finished); split so one message
-- stays under Postgres' size limit.
CREATE FUNCTION changes_notify(kind text, org uuid, ids uuid[]) RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
    i     uuid;
    chunk text := '';
BEGIN
    IF org IS NULL THEN RETURN; END IF;
    FOREACH i IN ARRAY coalesce(ids, '{}') LOOP
        IF length(chunk) + 37 > 7000 THEN PERFORM pg_notify('vantageprobe_changes', org::text || '|' || kind || '|' || chunk); chunk := ''; END IF;
        chunk := chunk || coalesce(i::text, '') || ',';
    END LOOP;
    PERFORM pg_notify('vantageprobe_changes', org::text || '|' || kind || '|' || chunk);
END $$;

CREATE FUNCTION runs_changes_notify() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    r record;
BEGIN
    FOR r IN SELECT org_id, array_agg(DISTINCT check_id) FILTER (WHERE check_id IS NOT NULL) AS ids FROM new_runs GROUP BY org_id LOOP
        PERFORM changes_notify('r', r.org_id, r.ids);
    END LOOP;
    RETURN NULL;
END $$;
CREATE TRIGGER runs_changes_notify AFTER INSERT ON runs REFERENCING NEW TABLE AS new_runs FOR EACH STATEMENT EXECUTE FUNCTION runs_changes_notify();

CREATE FUNCTION alert_state_changes_notify() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    r record;
BEGIN
    FOR r IN SELECT c.org_id, array_agg(DISTINCT c.id) AS ids FROM new_state s JOIN checks c ON c.id = s.check_id GROUP BY c.org_id LOOP
        PERFORM changes_notify('a', r.org_id, r.ids);
    END LOOP;
    RETURN NULL;
END $$;
CREATE TRIGGER alert_state_changes_ins AFTER INSERT ON alert_state REFERENCING NEW TABLE AS new_state FOR EACH STATEMENT EXECUTE FUNCTION alert_state_changes_notify();
CREATE TRIGGER alert_state_changes_upd AFTER UPDATE ON alert_state REFERENCING NEW TABLE AS new_state FOR EACH STATEMENT EXECUTE FUNCTION alert_state_changes_notify();

-- a run picked up by its agent, or finished: only when the status moved (a lease being extended says nothing new)
CREATE FUNCTION jobs_changes_notify() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    r record;
BEGIN
    FOR r IN SELECT c.org_id, array_agg(DISTINCT c.id) AS ids
               FROM new_jobs n JOIN old_jobs o ON o.id = n.id JOIN checks c ON c.id = n.check_id
              WHERE o.status IS DISTINCT FROM n.status GROUP BY c.org_id LOOP
        PERFORM changes_notify('j', r.org_id, r.ids);
    END LOOP;
    RETURN NULL;
END $$;
CREATE TRIGGER jobs_changes_notify AFTER UPDATE ON jobs REFERENCING OLD TABLE AS old_jobs NEW TABLE AS new_jobs FOR EACH STATEMENT EXECUTE FUNCTION jobs_changes_notify();
