/** An agent on a person's own Mac is told what is different there. Real SQL, the real handler. */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/services/project-data', () => ({
  getSession: vi.fn().mockResolvedValue(null),
  getAllHighConfidenceKnowledge: vi.fn().mockResolvedValue([]),
  getKnowledgeEntityIndex: vi.fn().mockResolvedValue({ entries: [], totalEntities: 0 }),
  getActivePolicies: vi.fn().mockResolvedValue([]),
}));

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { handleGetInstructions } from '../../../src/routes/mcp/instruction-tools';
import { MAC_INSTRUCTION } from '../../../src/routes/mcp/mac-instructions';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

describe("get_instructions on a person's own machine", () => {
  let sqlite: Database.Database;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema as unknown as Record<string, unknown>);
    sqlite.exec(`
      INSERT INTO users (id, email, role, status) VALUES ('u1', 'mac@example.test', 'user', 'active');
      INSERT INTO projects (id, user_id, name, repo_provider) VALUES ('p1', 'u1', 'App', 'github');
      INSERT INTO tasks (id, project_id, user_id, title, status, task_mode, created_by)
        VALUES ('t1', 'p1', 'u1', 'Build the app', 'in_progress', 'task', 'u1');`);
    // Every kind of machine is there at once, so a lookup that ignores the chat's own is noticed.
    for (const [name, facts] of [
      ['mac', { os: 'darwin', arch: 'arm64' }],
      ['linux', { os: 'linux', arch: 'amd64' }],
      ['rented', null],
    ] as const) {
      sqlite
        .prepare(
          `INSERT INTO nodes (id, user_id, name, status, health_status, node_role, node_class, runtime)
           VALUES (?, 'u1', ?, 'running', 'healthy', 'workspace', ?, 'vm')`
        )
        .run(`node-${name}`, name, facts ? 'user-owned' : 'managed');
      sqlite
        .prepare(
          `INSERT INTO workspaces (id, node_id, user_id, project_id, name, repository, branch, status, vm_size, vm_location)
           VALUES (?, ?, 'u1', 'p1', ?, 'example/app', 'main', 'running', 'small', 'nbg1')`
        )
        .run(`ws-${name}`, `node-${name}`, name);
      if (!facts) continue;
      sqlite
        .prepare(
          `INSERT INTO machine_enrollments (id, user_id, name, pool_scope, code_hash, expires_at, node_id, facts_json, created_at, updated_at)
           VALUES (?, 'u1', ?, 'user', ?, '2026-12-28', ?, ?, '2026-12-28', '2026-12-28')`
        )
        .run(`m-${name}`, name, `hash-${name}`, `node-${name}`, JSON.stringify(facts));
    }
  });
  afterEach(() => sqlite.close());

  async function told(workspaceId: string | undefined): Promise<string[]> {
    const response = await handleGetInstructions(
      1,
      {
        taskId: 't1',
        contextType: 'task',
        taskMode: 'task',
        projectId: 'p1',
        userId: 'u1',
        workspaceId,
        createdAt: '2026-12-28T00:00:00.000Z',
      } as Parameters<typeof handleGetInstructions>[1],
      { DATABASE: createSqliteD1(sqlite) } as Env
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: Array<{ text: string }> };
    return (JSON.parse(content[0]!.text) as { instructions: string[] }).instructions;
  }

  it.each([
    ['ws-mac', true],
    ['ws-linux', false],
    ['ws-rented', false],
    [undefined, false],
  ])('in workspace %s says what a Mac needs: %s', async (workspaceId, expected) => {
    const instructions = await told(workspaceId);
    expect(instructions.length).toBeGreaterThan(3);
    expect(instructions.includes(MAC_INSTRUCTION)).toBe(expected);
  });

  it.each([
    [
      'what the machine reported cannot be read',
      "UPDATE machine_enrollments SET facts_json = '{broken' WHERE id = 'm-mac'",
    ],
    ['the lookup fails', 'DROP TABLE machine_enrollments'],
    [
      'the workspace is in another project',
      `INSERT INTO projects (id, user_id, name, repo_provider) VALUES ('p2', 'u1', 'Other', 'github');
       UPDATE workspaces SET project_id = 'p2' WHERE id = 'ws-mac'`,
    ],
  ])('still answers, without the hint, when %s', async (_name, change) => {
    sqlite.exec(change);
    const instructions = await told('ws-mac');
    expect(instructions.length).toBeGreaterThan(3);
    expect(instructions).not.toContain(MAC_INSTRUCTION);
  });
});
