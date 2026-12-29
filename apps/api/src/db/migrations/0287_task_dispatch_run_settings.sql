-- Existing tasks keep their current runtime/profile settings. New dispatches persist
-- the resolved run settings for visibility, retry and recovery; no ownership predicates change.
ALTER TABLE tasks ADD COLUMN agent_run_settings_json TEXT;
