/**
 * What a workspace VM actually receives when the TaskRunner dispatches a devcontainer
 * workspace. Everything runs for real except the network: whatever the control plane asks
 * for or sends goes through `fetch`.
 */
import Database from 'better-sqlite3';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type {
  TaskRunnerContext,
  TaskRunnerState,
} from '../../../src/durable-objects/task-runner/types';
import { handleWorkspaceDispatch } from '../../../src/durable-objects/task-runner/workspace-steps';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const REGISTRY_PASSWORD = 'registry-password-that-must-not-leave';

let sqlite: Database.Database;

beforeEach(() => {
  sqlite = new Database(':memory:');
  createSchemaTables(sqlite, [schema.nodes, schema.workspaces, schema.projects]);
  sqlite.pragma('foreign_keys = OFF');
  const insert = (table: string, row: Record<string, unknown>) => {
    // Fill the other required columns, so the fixture only names what matters here.
    const columns = sqlite.pragma(`table_info(${table})`) as Array<{
      name: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    const full = { ...row };
    for (const column of columns) {
      if (column.notnull && column.dflt_value === null && !(column.name in full)) {
        full[column.name] = 'x';
      }
    }
    const names = Object.keys(full);
    sqlite
      .prepare(
        `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`
      )
      .run(...Object.values(full));
  };
  insert('projects', { id: 'project-1', repository: 'acme/app', repo_provider: 'github' });
  insert('nodes', { id: 'node-1', user_id: 'user-1', status: 'running', runtime: 'vm' });
  insert('workspaces', {
    id: 'workspace-1',
    user_id: 'user-1',
    node_id: 'node-1',
    project_id: 'project-1',
    repository: 'acme/app',
    status: 'creating',
  });
});

afterEach(() => {
  sqlite.close();
  vi.unstubAllGlobals();
});

describe('workspace dispatch payload', () => {
  it('carries no registry credential, and the control plane never asks for one', async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    const requests: Array<{ url: string; body: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const body =
          input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
        requests.push({ url, body });
        // Hands out a credential to anyone who asks, so a leak would show up below.
        if (url.includes('/registries/')) {
          return Response.json({
            success: true,
            result: {
              registry_host: 'registry.cloudflare.com',
              username: 'v1',
              password: REGISTRY_PASSWORD,
            },
          });
        }
        return Response.json({ workspaceId: 'workspace-1', status: 'creating' }, { status: 202 });
      })
    );
    const advanceToStep = vi.fn();
    const rc = {
      env: {
        DATABASE: createSqliteD1(sqlite),
        BASE_DOMAIN: 'sam.example',
        JWT_PRIVATE_KEY: await exportPKCS8(pair.privateKey),
        JWT_PUBLIC_KEY: await exportSPKI(pair.publicKey),
        // The cache is on, and the Worker holds a token that could mint credentials.
        DEVCONTAINER_CACHE_ENABLED: 'true',
        CF_ACCOUNT_ID: 'account-1',
        CF_API_TOKEN: 'cf-token',
      },
      ctx: { storage: { put: vi.fn(), setAlarm: vi.fn() } },
      assertRecoveryAuthority: vi.fn().mockResolvedValue(undefined),
      updateD1ExecutionStep: vi.fn(),
      advanceToStep,
      getWorkspaceDispatchTimeoutMs: () => 30_000,
      getWorkspaceDispatchBaseDelayMs: () => 100,
      getWorkspaceDispatchMaxDelayMs: () => 1_000,
    } as unknown as TaskRunnerContext;

    await handleWorkspaceDispatch(
      {
        taskId: 'task-1',
        projectId: 'project-1',
        userId: 'user-1',
        currentStep: 'workspace_dispatch',
        stepResults: { nodeId: 'node-1', workspaceId: 'workspace-1' },
        workspaceDispatchAttempts: 0,
        workspaceDispatchStartedAt: null,
        config: {
          repository: 'acme/app',
          branch: 'main',
          outputBranch: 'sam/out',
          defaultBranch: 'main',
          workspaceProfile: 'full',
          devcontainerConfigName: 'gpu',
        },
      } as unknown as TaskRunnerState,
      rc
    );

    // The dispatch went out for real, with what the VM needs to build the devcontainer.
    expect(advanceToStep).toHaveBeenCalledWith(expect.anything(), 'workspace_ready');
    const dispatch = requests.find(({ url }) => url.endsWith('/workspaces'));
    expect(JSON.parse(dispatch!.body)).toMatchObject({
      workspaceId: 'workspace-1',
      repository: 'acme/app',
      devcontainerConfigName: 'gpu',
      lightweight: false,
    });

    expect(requests.map(({ url }) => url)).toEqual([dispatch!.url]);
    expect(dispatch!.body).not.toContain(REGISTRY_PASSWORD);
    expect(dispatch!.body).not.toMatch(/registry|password|devcontainerCache"/i);
  });
});
