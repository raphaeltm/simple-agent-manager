/**
 * The agent-session row write on the start path is one upsert (`ensureAgentSessionRow`).
 * A retried start reaches it with the row already present, so the conflict branch is what
 * a retry runs. Real SQLite, so the ON CONFLICT clause is executed, not simulated.
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import {
  ensureAgentSessionRow,
  type SamAwareAgentStartInput,
} from '../../../src/services/agent-session-bootstrap';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const SESSION_ID = 'agent-session-1';

function input(overrides: Partial<SamAwareAgentStartInput> = {}): SamAwareAgentStartInput {
  return {
    nodeId: 'node-1',
    workspaceId: 'ws-1',
    projectId: 'project-1',
    userId: 'user-1',
    label: 'Task',
    agentType: 'claude-code',
    visibleInitialPrompt: 'do it',
    promptKind: 'task',
    ...overrides,
  };
}

type Row = {
  status: string;
  error_message: string | null;
  agent_profile_id: string | null;
  skill_id: string | null;
  runtime_contract_json: string | null;
  label: string | null;
  agent_type: string | null;
  created_at: string;
};

describe('ensureAgentSessionRow', () => {
  let sqlite: Database.Database;
  let db: ReturnType<typeof drizzle<typeof schema>>;

  const read = () =>
    sqlite
      .prepare(
        `SELECT status, error_message, agent_profile_id, skill_id, runtime_contract_json, label,
                agent_type, created_at
         FROM agent_sessions WHERE id = ?`
      )
      .get(SESSION_ID) as Row | undefined;
  const count = () =>
    (sqlite.prepare('SELECT count(*) AS n FROM agent_sessions').get() as { n: number }).n;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createSchemaTables(sqlite, [schema.agentSessions]);
    db = drizzle(createSqliteD1(sqlite), { schema });
  });

  it('creates the row with its runtime contract on a first start', async () => {
    await ensureAgentSessionRow(
      db,
      input({ agentProfileId: 'profile-1', skillId: 'skill-1' }),
      SESSION_ID,
      '{"promptKind":"task"}'
    );

    expect(read()).toMatchObject({
      status: 'running',
      error_message: null,
      agent_profile_id: 'profile-1',
      skill_id: 'skill-1',
      runtime_contract_json: '{"promptKind":"task"}',
      label: 'Task',
      agent_type: 'claude-code',
    });
    expect(count()).toBe(1);
  });

  it('resets a failed row on retry, keeping profile and skill the retry does not name', async () => {
    await ensureAgentSessionRow(
      db,
      input({ agentProfileId: 'profile-1', skillId: 'skill-1' }),
      SESSION_ID,
      '{"v":1}'
    );
    const createdAt = read()!.created_at;
    sqlite
      .prepare(`UPDATE agent_sessions SET status = 'error', error_message = 'boom' WHERE id = ?`)
      .run(SESSION_ID);

    await ensureAgentSessionRow(db, input({ label: 'Changed' }), SESSION_ID, '{"v":2}');

    expect(read()).toMatchObject({
      status: 'running',
      error_message: null,
      agent_profile_id: 'profile-1',
      skill_id: 'skill-1',
      runtime_contract_json: '{"v":2}',
      // Identity columns stay as first written, as before the upsert.
      label: 'Task',
      created_at: createdAt,
    });
    expect(count()).toBe(1);
  });

  it('takes the profile and skill a retry names', async () => {
    await ensureAgentSessionRow(
      db,
      input({ agentProfileId: 'profile-1', skillId: 'skill-1' }),
      SESSION_ID,
      '{"v":1}'
    );

    await ensureAgentSessionRow(
      db,
      input({ agentProfileId: 'profile-2', skillId: 'skill-2' }),
      SESSION_ID,
      '{"v":2}'
    );

    expect(read()).toMatchObject({ agent_profile_id: 'profile-2', skill_id: 'skill-2' });
  });
});
