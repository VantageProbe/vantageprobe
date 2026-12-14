-- What an alert recorded goes with the rule and the check it was about: deleting either removes it from the lists, the counts and the
-- timeline of every page, instead of leaving "fired" behind for something that no longer exists.
DELETE FROM alert_events e WHERE e.rule_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM alert_rules r WHERE r.id = e.rule_id);
DELETE FROM alert_events e WHERE e.check_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM checks c WHERE c.id = e.check_id);
ALTER TABLE alert_events DROP CONSTRAINT IF EXISTS alert_events_rule_fk;
ALTER TABLE alert_events ADD CONSTRAINT alert_events_rule_fk FOREIGN KEY (rule_id) REFERENCES alert_rules (id) ON DELETE CASCADE;
ALTER TABLE alert_events DROP CONSTRAINT IF EXISTS alert_events_check_fk;
ALTER TABLE alert_events ADD CONSTRAINT alert_events_check_fk FOREIGN KEY (check_id) REFERENCES checks (id) ON DELETE CASCADE;
