-- Durable authority for the startup-failure preservation episode. The JSON names the exact
-- workspace, node incarnation, generation, owner, project, chat and agent being captured.
-- NULL means ordinary sleep: existing snapshots keep their current capture/restore behavior.
-- New ordinary episodes and runtime rebindings clear the intent; an old intent never grants
-- permission to skip harness capture on a replacement runtime. This is additive and nullable.
ALTER TABLE session_snapshots ADD COLUMN startup_failure_intent_json TEXT;
