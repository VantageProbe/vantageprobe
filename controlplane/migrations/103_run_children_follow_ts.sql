-- A run's detail rows carry its ts (migration 102) and are found by (uid, ts). When a run's time is changed (a correction, a
-- backfill, a test), its details follow it, into another partition if the month changes. BEFORE UPDATE: a row that moves
-- between partitions is run as a delete and an insert, and AFTER UPDATE triggers do not fire for it.
-- SECURITY DEFINER: under a folder-limited user the children's policy looks for the run by its old time.
CREATE FUNCTION runs_move_children() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $f$
BEGIN
  UPDATE run_steps      SET ts = NEW.ts WHERE run_uid = OLD.uid AND ts = OLD.ts;
  UPDATE page_perf      SET ts = NEW.ts WHERE run_uid = OLD.uid AND ts = OLD.ts;
  UPDATE hops           SET ts = NEW.ts WHERE run_uid = OLD.uid AND ts = OLD.ts;
  UPDATE run_requests   SET ts = NEW.ts WHERE run_uid = OLD.uid AND ts = OLD.ts;
  UPDATE visual_results SET ts = NEW.ts WHERE run_uid = OLD.uid AND ts = OLD.ts;
  RETURN NEW;
END $f$;
CREATE TRIGGER runs_move_children BEFORE UPDATE OF ts ON runs
  FOR EACH ROW WHEN (OLD.ts IS DISTINCT FROM NEW.ts) EXECUTE FUNCTION runs_move_children();
