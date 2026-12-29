/**
 * Credential sync belongs to one generation of a workspace's runtime. A recovery keeps the workspace
 * and node ids and rotates `callback_generation`, so once every status reads `running` again the
 * generation is the only difference this route compares.
 *
 * Real: the route, signed RS256 callback tokens, the recovery writes, encryption and SQLite.
 */
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  persistRuntimeRecovered,
  persistRuntimeRecovering,
} from '../../src/durable-objects/vm-agent-container-recovery';
import type { Env } from '../../src/env';
import { AppError } from '../../src/middleware/error';
import { agentCredentialSyncRoutes } from '../../src/routes/workspaces/agent-credential-sync';
import { decrypt, encrypt } from '../../src/services/encryption';
import { signCurrentWorkspaceCallbackToken } from '../../src/services/jwt';
import { useRealCallbackJwtEnv } from '../helpers/real-callback-jwt-env';

const WORKSPACE = 'workspace-1';
const KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const NOW = '2026-12-29T00:00:00.000Z';
const runtime = useRealCallbackJwtEnv();

let env: Env;
/** Runs just before the final write. */
let beforeWrite: (() => Promise<void>) | null;

/** A Codex auth file issued at `generation`, as the agent keeps it. */
const codexAuth = (generation: number) => {
  const accessToken = [{ alg: 'none' }, { iat: generation }]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.');
  return JSON.stringify({
    tokens: {
      access_token: `${accessToken}.sig`,
      refresh_token: `refresh-${generation}`,
      account_id: 'account-1',
    },
  });
};
const AGENTS = [
  { agentType: 'openai-codex', ccKind: 'auth-json', stored: codexAuth(1), synced: codexAuth(2) },
  { agentType: 'claude-code', ccKind: 'oauth-token', stored: 'stored', synced: 'synced' },
];

async function seed({ agentType, ccKind, stored }: (typeof AGENTS)[number]): Promise<void> {
  const { ciphertext, iv } = await encrypt(stored, KEY);
  runtime.sqlite.exec(`
    INSERT INTO users (id, name, email) VALUES ('user-1', 'Developer', 'dev@example.com');
    INSERT INTO projects (id, user_id, name, repository)
      VALUES ('project-1', 'user-1', 'Project', 'acme/repo');
    INSERT INTO nodes (id, user_id, name, status, runtime, callback_generation)
      VALUES ('node-1', 'user-1', 'node', 'running', 'cf-container', 'runtime-1');
    INSERT INTO workspaces
      (id, user_id, node_id, project_id, chat_session_id, name, status, callback_generation)
      VALUES ('${WORKSPACE}', 'user-1', 'node-1', 'project-1', 'chat-1', 'workspace', 'running', 'runtime-1');
    INSERT INTO agent_sessions (id, user_id, workspace_id, status, agent_type)
      VALUES ('agent-1', 'user-1', '${WORKSPACE}', 'running', '${agentType}');
    INSERT INTO cc_credentials (id, owner_id, name, kind, encrypted_token, iv, is_active, created_at, updated_at)
      VALUES ('credential-1', 'user-1', 'Account', '${ccKind}', '${ciphertext}', '${iv}', 1, '${NOW}', '${NOW}');
    INSERT INTO cc_configurations (id, owner_id, name, consumer_kind, consumer_target, credential_id, is_active, created_at, updated_at)
      VALUES ('configuration-1', 'user-1', 'Account', 'agent', '${agentType}', 'credential-1', 1, '${NOW}', '${NOW}');
    INSERT INTO cc_attachments (id, user_id, project_id, consumer_kind, consumer_target, configuration_id, is_active, created_at, updated_at)
      VALUES ('attachment-1', 'user-1', NULL, 'agent', '${agentType}', 'configuration-1', 1, '${NOW}', '${NOW}');`);
}

async function storedCredential(): Promise<string> {
  const row = runtime.sqlite.prepare('SELECT encrypted_token, iv FROM cc_credentials').get() as {
    encrypted_token: string;
    iv: string;
  };
  return decrypt(row.encrypted_token, row.iv, KEY);
}

/** The container is recovered in place, through the real writes, and runs again. */
async function replaceRuntime(): Promise<void> {
  const before = generation();
  const target = await persistRuntimeRecovering(env, {
    nodeId: 'node-1',
    workspaceId: WORKSPACE,
    userId: 'user-1',
    projectId: 'project-1',
    chatSessionId: 'chat-1',
    agentSessionId: 'agent-1',
    runtimeIncarnationId: null,
  });
  if (!target) throw new Error('the recovery was not recorded');
  expect(await persistRuntimeRecovered(env, target, 'none')).toBe(true);
  expect(generation()).not.toBe(before);
}

const generation = () =>
  runtime.sqlite.prepare('SELECT callback_generation FROM workspaces').pluck().get();

/** Sends a sync whose body the route has to wait for: `whileReading` runs once it starts reading. */
async function sync(
  agent: (typeof AGENTS)[number],
  whileReading: () => Promise<void> = async () => {}
): Promise<Response> {
  const app = new Hono<{ Bindings: Env }>();
  app.onError((err, c) =>
    err instanceof AppError
      ? c.json(err.toJSON(), err.statusCode as never)
      : c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500)
  );
  app.route('/api/workspaces', agentCredentialSyncRoutes);
  const token = await signCurrentWorkspaceCallbackToken(WORKSPACE, env);
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        await whileReading();
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({
              agentType: agent.agentType,
              credentialKind: 'oauth-token',
              credential: agent.synced,
            })
          )
        );
        controller.close();
      },
    },
    { highWaterMark: 0 }
  );
  return app.request(
    `/api/workspaces/${WORKSPACE}/agent-credential-sync`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body,
      duplex: 'half',
    } as RequestInit,
    env
  );
}

beforeEach(() => {
  beforeWrite = null;
  const database = new Proxy(runtime.env.DATABASE, {
    get(target, property, receiver) {
      if (property !== 'batch') return Reflect.get(target, property, receiver);
      return async (statements: D1PreparedStatement[]) => {
        const hook = beforeWrite;
        beforeWrite = null;
        await hook?.();
        return target.batch(statements);
      };
    },
  });
  env = { ...runtime.env, DATABASE: database, ENCRYPTION_KEY: KEY } as Env;
});

// Null: a runtime that was never replaced. Its token carries no generation.
const CASES = AGENTS.flatMap((agent) => ['runtime-1', null].map((first) => ({ agent, first })));

describe.each(CASES)(
  'credential sync for $agent.agentType, generation $first',
  ({ agent, first }) => {
    beforeEach(async () => {
      await seed(agent);
      runtime.sqlite.prepare('UPDATE workspaces SET callback_generation = ?').run(first);
      runtime.sqlite.prepare('UPDATE nodes SET callback_generation = ?').run(first);
    });

    it('stores what the current runtime sends', async () => {
      const response = await sync(agent);

      expect(await response.json()).toEqual({ success: true, updated: true });
      expect(await storedCredential()).toBe(agent.synced);
    });

    it('stores what a recovered runtime sends', async () => {
      await replaceRuntime();

      const response = await sync(agent);

      expect(await response.json()).toEqual({ success: true, updated: true });
      expect(await storedCredential()).toBe(agent.synced);
    });

    it('stores nothing when the runtime is replaced while the request is read', async () => {
      const response = await sync(agent, replaceRuntime);

      expect(await storedCredential()).toBe(agent.stored);
      expect(response.status).toBe(410);
    });

    it('stores nothing when the runtime is replaced just before the write', async () => {
      beforeWrite = replaceRuntime;

      const response = await sync(agent);

      expect(await storedCredential()).toBe(agent.stored);
      expect(response.status).toBe(410);
    });
  }
);
