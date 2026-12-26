-- What SAM last asked the agent before a sleep: which important files did not fit the save
-- (`services/session-sleep-question.ts`). NULL means it never asked. The record outlives the
-- sleep attempt, so an agent is asked once and not again for the same files.
ALTER TABLE session_snapshots ADD COLUMN sleep_question_json TEXT;
