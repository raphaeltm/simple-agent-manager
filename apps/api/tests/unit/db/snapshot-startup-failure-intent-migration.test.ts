import { readFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

it('adds nullable startup preservation authority without changing existing snapshot state', () => {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec(
      "CREATE TABLE session_snapshots(id TEXT PRIMARY KEY, manifest_json TEXT); INSERT INTO session_snapshots VALUES ('existing','retained')"
    );
    sqlite.exec(
      readFileSync(
        new URL(
          '../../../src/db/migrations/0271_session_snapshot_startup_failure_intent.sql',
          import.meta.url
        ),
        'utf8'
      )
    );
    expect(sqlite.prepare('SELECT * FROM session_snapshots').get()).toEqual({
      id: 'existing',
      manifest_json: 'retained',
      startup_failure_intent_json: null,
    });
    const intent = JSON.stringify({
      workspaceId: 'workspace',
      nodeId: 'node',
      userId: 'owner',
      projectId: 'project',
      chatSessionId: 'chat',
      agentSessionId: 'agent',
      nodeRuntimeIncarnationId: 'incarnation',
      workspaceGeneration: null,
    });
    sqlite
      .prepare('UPDATE session_snapshots SET startup_failure_intent_json = ? WHERE id = ?')
      .run(intent, 'existing');
    expect(
      sqlite.prepare('SELECT startup_failure_intent_json FROM session_snapshots').get()
    ).toEqual({
      startup_failure_intent_json: intent,
    });
  } finally {
    sqlite.close();
  }
});
