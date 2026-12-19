-- Index of full debugging-agent run traces (idea 01M9EB7X13ZS01R7GF2G2V3G42, Part A).
-- The redacted trace document lives in the private platform R2 bucket under
-- `debug-agent-traces/<yyyy>/<mm>/<id>.json`; this row lets traces, including those of runs that
-- failed before any diagnosis existed, be listed without scanning R2.
-- New table only: no existing table or row changes. The daily operations-telemetry retention
-- sweep deletes the R2 object, then this row, once `created_at` is older than
-- `operations.debugAgentTraceRetentionDays`.
CREATE TABLE IF NOT EXISTS debug_agent_traces (
  id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  driver TEXT NOT NULL,
  feature_key TEXT NOT NULL,
  model TEXT NOT NULL,
  outcome TEXT NOT NULL,
  failure_code TEXT,
  run_id TEXT,
  diagnosis_id TEXT,
  error_id TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_debug_agent_traces_created ON debug_agent_traces (created_at, id);
CREATE INDEX IF NOT EXISTS idx_debug_agent_traces_run ON debug_agent_traces (run_id);
CREATE INDEX IF NOT EXISTS idx_debug_agent_traces_diagnosis ON debug_agent_traces (diagnosis_id);
