import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import { startupSleepRetryMatches } from '../../../src/durable-objects/node-lifecycle-startup-sleep';
import type { PendingWorkspaceDeletion } from '../../../src/durable-objects/node-lifecycle-workspace-deletion-support';
import type { Env } from '../../../src/env';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const intent = {
  version: 1,
  taskId: 'task',
  workspaceId: 'workspace',
  nodeId: 'node',
  userId: 'user',
  projectId: 'project',
  chatSessionId: 'chat',
  agentSessionId: 'agent',
  nodeRuntimeIncarnationId: 'runtime1',
  workspaceGeneration: 'w1',
  sleepRetry: { owner: 'handoff_pending', snapshotGeneration: 'snapshot1', sleepClaimId: 'claim1' },
};
const entry: PendingWorkspaceDeletion = {
  operation: 'startup_sleep',
  workspaceId: 'workspace',
  workspaceGeneration: 'w1',
  nodeId: 'node',
  nodeUserId: 'user',
  nodeRuntime: 'cf-container',
  nodeProviderInstanceId: 'provider',
  nodeRuntimeIncarnationId: 'runtime1',
  userId: 'user',
  projectId: 'project',
  chatSessionId: 'chat',
  deleteAt: 1,
  startupSleepRetry: {
    snapshotGeneration: 'snapshot1',
    sleepClaimId: 'claim1',
    startupFailureIntentJson: JSON.stringify(intent),
  },
};

describe('startup sleep queue scope against real SQL', () => {
  let sqlite: Database.Database;
  let env: Env;
  beforeEach(() => {
    sqlite = new Database(':memory:');
    createSchemaTables(sqlite, [schema.nodes, schema.workspaces, schema.sessionSnapshots]);
    env = { DATABASE: createSqliteD1(sqlite) } as Env;
    sqlite.exec(`INSERT INTO nodes (id,user_id,runtime,status,provider_instance_id,runtime_incarnation_id)
      VALUES ('node','user','cf-container','running','provider','runtime1');
      INSERT INTO workspaces (id,user_id,node_id,project_id,chat_session_id,status,eviction_generation)
      VALUES ('workspace','user','node','project','chat','running','w1');`);
    sqlite
      .prepare(
        `INSERT INTO session_snapshots (id,workspace_id,node_id,user_id,project_id,chat_session_id,
      sleep_status,sleep_claim_id,snapshot_generation,startup_failure_intent_json)
      VALUES ('snapshot','workspace','node','user','project','chat','stopping','claim1','snapshot1',?)`
      )
      .run(JSON.stringify(intent));
  });
  afterEach(() => sqlite.close());

  it('accepts pending -> owned metadata changes within the same exact episode', async () => {
    expect(await startupSleepRetryMatches(env, entry)).toBe(true);
    sqlite
      .prepare('UPDATE session_snapshots SET startup_failure_intent_json=?')
      .run(
        JSON.stringify({ ...intent, sleepRetry: { ...intent.sleepRetry, owner: 'node_lifecycle' } })
      );
    expect(await startupSleepRetryMatches(env, entry)).toBe(true);
  });
  it('does not resume hot retry after handoff operator quarantine', async () => {
    sqlite.prepare('UPDATE session_snapshots SET startup_failure_intent_json=?').run(
      JSON.stringify({
        ...intent,
        sleepRetry: { ...intent.sleepRetry, owner: 'handoff_quarantined' },
      })
    );
    expect(await startupSleepRetryMatches(env, entry)).toBe(false);
  });
  it.each([
    "UPDATE nodes SET runtime_incarnation_id='replacement'",
    "UPDATE session_snapshots SET snapshot_generation='replacement'",
    "UPDATE session_snapshots SET sleep_claim_id='replacement'",
    'UPDATE workspaces SET chat_session_id=NULL',
    "UPDATE session_snapshots SET sleep_status='sleeping'",
    "UPDATE session_snapshots SET startup_failure_intent_json='{}'",
  ])('refuses superseded ownership without touching the runtime: %s', async (mutation) => {
    sqlite.exec(mutation);
    expect(await startupSleepRetryMatches(env, entry)).toBe(false);
  });
});
