-- Alert rules can ask for agreement between locations: fire only when at least N agents see the problem, and track it as one alert
-- for the check rather than one per agent.
ALTER TABLE alert_rules ADD COLUMN min_agents int CHECK (min_agents IS NULL OR min_agents BETWEEN 1 AND 100);
