-- Memory predictions recorded in shadow mode when a VM task is dispatched
-- (services/memory-prediction/shadow.ts). Nothing reads them to make a decision: they are compared
-- later with the peak in workspace_resource_summaries (services/memory-prediction/scorecard.ts).
--
-- One row per task and predictor. p_* is the predictor's full distribution over the peak in GB
-- (1 GB = 1024^3 bytes; each bucket includes its upper bound) and sums to 1. There is no column
-- for the title or prompt, on purpose.
--
-- Additive: one new table. Tasks dispatched before it have no rows. A row means nothing without
-- its task, so it goes with the task (ON DELETE CASCADE, served by the primary key).
CREATE TABLE task_memory_predictions (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  predictor TEXT NOT NULL,
  p_up_to_1gb REAL NOT NULL,
  p_1_to_2gb REAL NOT NULL,
  p_2_to_4gb REAL NOT NULL,
  p_4_to_8gb REAL NOT NULL,
  p_over_8gb REAL NOT NULL,
  -- Finished tasks the predictor learned from; NULL when it uses none.
  sample_count INTEGER,
  is_subtask INTEGER NOT NULL,
  -- The memory the task was really dispatched with, and where that came from; NULL when the
  -- dispatch carried no reservation.
  requested_memory_mb INTEGER,
  requested_memory_source TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, predictor)
);

-- The daily retention purge and the scorecard's window.
CREATE INDEX idx_task_memory_predictions_created ON task_memory_predictions (created_at);
