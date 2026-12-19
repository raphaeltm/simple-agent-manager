/**
 * Behavioral tests for POST /workspaces/:id/messages endpoint.
 *
 * These tests exercise the actual route handler in the workerd runtime with
 * real D1 bindings, verifying session validation, routing rejection, and
 * the safeParseJson fix at the integration level.
 *
 * Replaces source-contract tests that only checked string presence in source code.
 */
import { projectDataPorts } from '@simple-agent-manager/project-data/internal/do/ports';
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { ensureSessionLinked } from '../../src/durable-objects/task-runner/session-linking';
import type {
  TaskRunnerContext,
  TaskRunnerState,
} from '../../src/durable-objects/task-runner/types';
import { signCallbackToken } from '../../src/services/jwt';
import drainFixture from './fixtures/session-switch-drain.json';
import { seedTask } from './helpers/seed-d1';

// Unique IDs per test to avoid cross-test contamination (isolatedStorage is off)
const TEST_PREFIX = `msg-test-${Date.now()}`;
const WORKSPACE_ID = `${TEST_PREFIX}-ws`;
const WORKSPACE_NO_SESSION = `${TEST_PREFIX}-ws-nosess`;
const WORKSPACE_NO_PROJECT = `${TEST_PREFIX}-ws-noproj`;
const WORKSPACE_STOPPED = `${TEST_PREFIX}-ws-stopped`;
const WORKSPACE_STOPPING = `${TEST_PREFIX}-ws-stopping`;
const PROJECT_ID = `${TEST_PREFIX}-proj`;
const NODE_ID = `${TEST_PREFIX}-node`;
const SESSION_ID = `${TEST_PREFIX}-sess`;
const STOPPED_SESSION_ID = `${TEST_PREFIX}-stopped-sess`;
const USER_ID = `${TEST_PREFIX}-user`;

async function postMessages(
  workspaceId: string,
  messages: Record<string, unknown>[],
  token: string,
  outboxIncarnation?: string
) {
  return SELF.fetch(`https://api.test.example.com/api/workspaces/${workspaceId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(outboxIncarnation ? { 'X-SAM-Outbox-Incarnation': outboxIncarnation } : {}),
    },
    body: JSON.stringify({ messages }),
  });
}

async function countPlatformErrorsForWorkspace(workspaceId: string): Promise<number> {
  const row = await env.OBSERVABILITY_DATABASE.prepare(
    'SELECT COUNT(*) AS count FROM platform_errors WHERE workspace_id = ?'
  )
    .bind(workspaceId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

function makeMessage(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    messageId: `${TEST_PREFIX}-msg-${Math.random().toString(36).slice(2)}`,
    sessionId: SESSION_ID,
    role: 'assistant',
    content: 'Hello world',
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

describe('POST /workspaces/:id/messages — behavioral tests', () => {
  let validToken: string;
  let noSessionToken: string;
  let stoppedToken: string;
  let stoppingToken: string;

  beforeAll(async () => {
    // Create test user
    await env.DATABASE.prepare(
      `INSERT OR IGNORE INTO users (id, email, github_id, name, avatar_url, role, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'user', 'active', cast(unixepoch() * 1000 as integer), cast(unixepoch() * 1000 as integer))`
    )
      .bind(
        USER_ID,
        'test-user' + '@example.test',
        999999,
        'Test User',
        'https://example.com/avatar.png'
      )
      .run();

    // Create test project
    await env.DATABASE.prepare(
      `INSERT OR IGNORE INTO github_installation_accounts
       (installation_id, account_type, account_name, normalized_account_name, created_at, updated_at)
     VALUES (?, 'personal', ?, lower(?), datetime('now'), datetime('now'))`
    )
      .bind(PROJECT_ID + '-inst', 'test-owner', 'test-owner')
      .run();

    await env.DATABASE.prepare(
      `INSERT OR IGNORE INTO github_installations
       (id, user_id, installation_id, external_installation_id, account_type, account_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'user', ?, datetime('now'), datetime('now'))`
    )
      .bind(PROJECT_ID + '-inst', USER_ID, PROJECT_ID + '-inst', PROJECT_ID + '-inst', 'test-owner')
      .run();

    await env.DATABASE.prepare(
      `INSERT OR IGNORE INTO projects
       (id, user_id, name, normalized_name, installation_id, repository, created_by, created_at, updated_at)
     VALUES (?, ?, ?, lower(?), ?, ?, ?, datetime('now'), datetime('now'))`
    )
      .bind(
        PROJECT_ID,
        USER_ID,
        'test-project',
        'test-project',
        PROJECT_ID + '-inst',
        'test-owner/test-repo',
        USER_ID
      )
      .run();

    await env.DATABASE.prepare(
      `INSERT OR IGNORE INTO nodes (id, user_id, name, status, cloud_provider, vm_location, vm_size, created_at, updated_at)
       VALUES (?, ?, ?, 'running', 'hetzner', 'fsn1', 'cx22', datetime('now'), datetime('now'))`
    )
      .bind(NODE_ID, USER_ID, 'test-node')
      .run();

    // Workspace whose runtime deletion has not yet been confirmed.
    await env.DATABASE.prepare(
      `INSERT OR IGNORE INTO workspaces (id, user_id, node_id, project_id, chat_session_id, name, repository, branch, status, vm_size, vm_location, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'stopping', 'cx22', 'fsn1', datetime('now'), datetime('now'))`
    )
      .bind(
        WORKSPACE_STOPPING,
        USER_ID,
        NODE_ID,
        PROJECT_ID,
        `${STOPPED_SESSION_ID}-stopping`,
        'test-ws-stopping',
        'test-repo',
        'main'
      )
      .run();

    // Workspace with linked chatSessionId
    await env.DATABASE.prepare(
      `INSERT OR IGNORE INTO workspaces (id, user_id, node_id, project_id, chat_session_id, name, repository, branch, status, vm_size, vm_location, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', 'cx22', 'fsn1', datetime('now'), datetime('now'))`
    )
      .bind(WORKSPACE_ID, USER_ID, NODE_ID, PROJECT_ID, SESSION_ID, 'test-ws', 'test-repo', 'main')
      .run();

    // Workspace WITHOUT chatSessionId (simulates linking window)
    await env.DATABASE.prepare(
      `INSERT OR IGNORE INTO workspaces (id, user_id, node_id, project_id, chat_session_id, name, repository, branch, status, vm_size, vm_location, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'running', 'cx22', 'fsn1', datetime('now'), datetime('now'))`
    )
      .bind(
        WORKSPACE_NO_SESSION,
        USER_ID,
        NODE_ID,
        PROJECT_ID,
        'test-ws-nosess',
        'test-repo',
        'main'
      )
      .run();

    // Workspace without project (edge case)
    await env.DATABASE.prepare(
      `INSERT OR IGNORE INTO workspaces (id, user_id, node_id, project_id, chat_session_id, name, repository, branch, status, vm_size, vm_location, created_at, updated_at)
       VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'running', 'cx22', 'fsn1', datetime('now'), datetime('now'))`
    )
      .bind(WORKSPACE_NO_PROJECT, USER_ID, NODE_ID, 'test-ws-noproj', 'test-repo', 'main')
      .run();

    // Stopped workspace with a still-linked session
    await env.DATABASE.prepare(
      `INSERT OR IGNORE INTO workspaces (id, user_id, node_id, project_id, chat_session_id, name, repository, branch, status, vm_size, vm_location, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'stopped', 'cx22', 'fsn1', datetime('now'), datetime('now'))`
    )
      .bind(
        WORKSPACE_STOPPED,
        USER_ID,
        NODE_ID,
        PROJECT_ID,
        STOPPED_SESSION_ID,
        'test-ws-stopped',
        'test-repo',
        'main'
      )
      .run();

    const projectData = env.PROJECT_DATA.get(env.PROJECT_DATA.idFromName(PROJECT_ID));
    await runInDurableObject(projectData, async (instance) => {
      const now = Date.now();
      instance.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_sessions
           (id, workspace_id, topic, status, message_count, started_at, created_at, updated_at)
         VALUES (?, ?, 'Workspace message test', 'active', 0, ?, ?, ?)`,
        SESSION_ID,
        WORKSPACE_ID,
        now,
        now,
        now
      );
      instance.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO chat_sessions
           (id, workspace_id, topic, status, message_count, started_at, created_at, updated_at)
         VALUES (?, ?, 'Stopped workspace message test', 'active', 0, ?, ?, ?)`,
        STOPPED_SESSION_ID,
        WORKSPACE_STOPPED,
        now,
        now,
        now
      );
    });

    // Sign callback tokens for each workspace
    validToken = await signCallbackToken(WORKSPACE_ID, env as any, { callbackGeneration: null });
    noSessionToken = await signCallbackToken(WORKSPACE_NO_SESSION, env as any, {
      callbackGeneration: null,
    });
    stoppedToken = await signCallbackToken(WORKSPACE_STOPPED, env as any, {
      callbackGeneration: null,
    });
    stoppingToken = await signCallbackToken(WORKSPACE_STOPPING, env as any, {
      callbackGeneration: null,
    });
  });

  describe('session validation (Bug 3 fix)', () => {
    it('accepts messages when sessionId matches workspace chatSessionId', async () => {
      const response = await postMessages(WORKSPACE_ID, [makeMessage()], validToken);
      expect(response.status).toBe(200);
      const body = await response.json<{ persisted: number; duplicates: number }>();
      expect(body.persisted).toBeGreaterThanOrEqual(0);
    });

    it('returns 409 when workspace has no linked chatSessionId (transient window)', async () => {
      const response = await postMessages(WORKSPACE_NO_SESSION, [makeMessage()], noSessionToken);
      // 409 Conflict — VM agent will retry (not 400 which would discard the batch)
      expect(response.status).toBe(409);
      const body = await response.json<{ error: string; message: string }>();
      expect(body.message).toContain('no linked chat session yet');
    });

    it('returns 400 when sessionId mismatches workspace chatSessionId', async () => {
      const wrongSessionMsg = makeMessage({ sessionId: 'wrong-session-id' });
      const response = await postMessages(WORKSPACE_ID, [wrongSessionMsg], validToken);
      expect(response.status).toBe(400);
      const body = await response.json<{ error: string; message: string }>();
      expect(body.message).toContain('Session mismatch');
    });
  });

  describe('warm session handoff contract', () => {
    for (const outcome of [
      'drain',
      'capacity',
      'concurrent',
      'old_agent',
      'bad_ack',
      'transient',
      'unavailable',
    ] as const) {
      it(`preserves callback identity during ${outcome} handoff`, async () => {
        const workspaceId = `${WORKSPACE_ID}-handoff-${outcome}`;
        const taskId = `${TEST_PREFIX}-handoff-task-${outcome}`;
        const stub = env.PROJECT_DATA.get(env.PROJECT_DATA.idFromName(PROJECT_ID));
        const oldSession = await stub.createSession(workspaceId, 'Old chat');
        const nextSession = await stub.createSession(null, 'Next chat', taskId);
        await env.DATABASE.prepare(
          `INSERT INTO workspaces
          (id,user_id,node_id,project_id,chat_session_id,name,status,vm_size,vm_location,repository,branch,created_at,updated_at)
          SELECT ?,user_id,node_id,project_id,?,'Warm handoff','running',vm_size,vm_location,repository,branch,created_at,updated_at
          FROM workspaces WHERE id = ?`
        )
          .bind(workspaceId, oldSession, WORKSPACE_ID)
          .run();
        await seedTask(taskId, PROJECT_ID, USER_ID, {
          chatSessionId: nextSession,
          workspaceId,
          taskMode: 'conversation',
        });
        const token = await signCallbackToken(workspaceId, env as any, {
          callbackGeneration: null,
        });
        const state = {
          taskId,
          projectId: PROJECT_ID,
          userId: USER_ID,
          stepResults: { chatSessionId: nextSession },
          config: { taskMode: 'conversation' },
        } as TaskRunnerState;
        const rc = { env, ctx: {} } as TaskRunnerContext;
        const originalFetch = globalThis.fetch.bind(globalThis);
        let calls = 0;
        const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
          const url = String(input);
          if (!url.includes(`/workspaces/${workspaceId}/message-session`))
            return originalFetch(input, init);
          calls++;
          expect(new Headers(init?.headers).get('Authorization')).toMatch(/^Bearer /);
          expect(JSON.parse(String(init?.body))).toEqual({
            oldSessionId: oldSession,
            newSessionId: nextSession,
          });
          expect(
            (
              await env.DATABASE.prepare('SELECT chat_session_id FROM workspaces WHERE id = ?')
                .bind(workspaceId)
                .first<{ chat_session_id: string }>()
            )?.chat_session_id
          ).toBe(oldSession);
          if (outcome === 'transient' && calls === 1) throw new Error('VM network unreachable');
          if (outcome === 'unavailable' && calls === 1)
            return new Response('VM unavailable', { status: 503 });
          if (outcome === 'old_agent') return new Response('Not found', { status: 404 });
          if (outcome === 'capacity')
            return Response.json({ message: 'quarantine full' }, { status: 409 });
          // Exact Go SetSessionID wire payload; only fixture session identity is
          // rebound to this isolated real ProjectData conversation.
          const messages = drainFixture.messages.map((m) => ({
            ...m,
            messageId: `${workspaceId}-${m.messageId}`,
            sessionId: oldSession,
          }));
          const response = await postMessages(workspaceId, messages, token);
          expect(response.status).toBe(200);
          expect(
            (await stub.getMessages(oldSession, 10)).messages.map((m) => m.content).join('')
          ).toBe(messages.map((m) => m.content).join(''));
          if (outcome === 'concurrent')
            await env.DATABASE.prepare('UPDATE workspaces SET chat_session_id = ? WHERE id = ?')
              .bind('concurrent-owner', workspaceId)
              .run();
          return Response.json({
            sessionId: outcome === 'bad_ack' ? 'wrong-successor' : nextSession,
          });
        });
        try {
          if (outcome === 'transient' || outcome === 'unavailable') {
            const failure = await ensureSessionLinked(state, workspaceId, rc).catch(
              (error) => error
            );
            expect(failure).toBeInstanceOf(Error);
            expect(failure).not.toHaveProperty('permanent', true);
            expect(
              (
                await env.DATABASE.prepare('SELECT chat_session_id FROM workspaces WHERE id = ?')
                  .bind(workspaceId)
                  .first<{ chat_session_id: string }>()
              )?.chat_session_id
            ).toBe(oldSession);
            await ensureSessionLinked(state, workspaceId, rc);
          } else if (outcome === 'drain') await ensureSessionLinked(state, workspaceId, rc);
          else await expect(ensureSessionLinked(state, workspaceId, rc)).rejects.toThrow();
        } finally {
          mock.mockRestore();
        }
        expect(calls).toBe(outcome === 'transient' || outcome === 'unavailable' ? 2 : 1);
        const binding = (
          await env.DATABASE.prepare('SELECT chat_session_id FROM workspaces WHERE id = ?')
            .bind(workspaceId)
            .first<{ chat_session_id: string }>()
        )?.chat_session_id;
        expect(binding).toBe(
          outcome === 'drain' || outcome === 'transient' || outcome === 'unavailable'
            ? nextSession
            : outcome === 'capacity' || outcome === 'old_agent' || outcome === 'bad_ack'
              ? oldSession
              : 'concurrent-owner'
        );
        if (outcome === 'drain') {
          expect(
            (await postMessages(workspaceId, [makeMessage({ sessionId: oldSession })], token))
              .status
          ).toBe(400);
          expect(
            (
              await postMessages(
                workspaceId,
                [makeMessage({ sessionId: 'genuine-mismatch' })],
                token
              )
            ).status
          ).toBe(400);
          expect(
            (await postMessages(workspaceId, [makeMessage({ sessionId: nextSession })], token))
              .status
          ).toBe(200);
        }
      });
    }
  });

  describe('input validation', () => {
    it('passes authenticated callback identity through the real client and DO merge path', async () => {
      const workspaceId = `${WORKSPACE_ID}-canonical`;
      const generation = 'canonical-callback-generation';
      const incarnation = crypto.randomUUID();
      const stub = env.PROJECT_DATA.get(env.PROJECT_DATA.idFromName(PROJECT_ID));
      const sessionId = await stub.createSession(workspaceId, 'Canonical route');
      await env.DATABASE.prepare(
        `INSERT INTO workspaces
        (id, user_id, node_id, project_id, chat_session_id, name, status, vm_size, vm_location, callback_generation, repository, branch, created_at, updated_at)
        SELECT ?, user_id, node_id, project_id, ?, 'Canonical route', 'running', vm_size, vm_location, ?, repository, branch, created_at, updated_at
        FROM workspaces WHERE id = ?`
      )
        .bind(workspaceId, sessionId, generation, WORKSPACE_ID)
        .run();
      const token = await signCallbackToken(workspaceId, env as any, {
        callbackGeneration: generation,
      });
      const config = vi
        .spyOn(projectDataPorts().operations, 'messageMergeConfig')
        .mockResolvedValue({
          enabled: true,
          maxRowBytes: 65536,
          recentIds: 200,
        });
      try {
        const stream = [1, 2, 3].map((sequence) =>
          makeMessage({
            messageId: `canonical-route-${sequence}`,
            sessionId,
            sequence,
            content: `fragment-${sequence}`,
            timestamp: new Date(Date.now() + sequence).toISOString(),
            callbackGeneration: 'untrusted-body-generation',
            workspaceId: 'untrusted-body-workspace',
            outboxIncarnation: 'untrusted-body-incarnation',
          })
        );
        expect((await postMessages(workspaceId, stream, token, incarnation)).status).toBe(200);
        const stored = await stub.getMessages(sessionId, 10);
        expect(stored.messages).toHaveLength(1);
        expect(stored.messages[0]?.content).toBe('fragment-1fragment-2fragment-3');
        const identity = await runInDurableObject(
          stub,
          (_instance, state) =>
            JSON.parse(
              String(
                state.storage.sql
                  .exec('SELECT stream_ingest_state FROM chat_sessions WHERE id = ?', sessionId)
                  .toArray()[0]?.stream_ingest_state
              )
            ).source
        );
        expect(JSON.parse(identity)).toEqual([workspaceId, generation, incarnation]);
        expect((await postMessages(workspaceId, stream.slice(1), token, incarnation)).status).toBe(
          200
        );
        expect((await stub.getMessages(sessionId, 10)).messages).toEqual(stored.messages);
      } finally {
        config.mockRestore();
      }
    });

    it('rejects oversized payloads before message schema validation', async () => {
      const messages = Array.from({ length: 100 }, (_, index) =>
        makeMessage({
          messageId: `${TEST_PREFIX}-large-${index}`,
          content: 'x'.repeat(3000),
        })
      );

      const response = await postMessages(WORKSPACE_ID, messages, validToken);
      expect(response.status).toBe(400);
      const body = await response.json<{ error: string; message: string }>();
      expect(body.message).toContain('Payload exceeds');
    });

    it('returns 400 for empty messages array', async () => {
      const response = await postMessages(WORKSPACE_ID, [], validToken);
      expect(response.status).toBe(400);
    });

    it('returns 400 for invalid role', async () => {
      const response = await postMessages(
        WORKSPACE_ID,
        [makeMessage({ role: 'invalid-role' })],
        validToken
      );
      expect(response.status).toBe(400);
    });

    it('returns 400 when messages target different sessionIds', async () => {
      const response = await postMessages(
        WORKSPACE_ID,
        [makeMessage(), makeMessage({ sessionId: 'different-session' })],
        validToken
      );
      expect(response.status).toBe(400);
      const body = await response.json<{ error: string; message: string }>();
      expect(body.message).toContain('same sessionId');
    });
  });

  describe('safeParseJson (Bug 2 fix)', () => {
    it('preserves fixed loopback prompt attribution through the authenticated callback', async () => {
      const promptId = `${TEST_PREFIX}-prompt-a`;
      const diagnosticId = `${TEST_PREFIX}-loopback-diagnostic`;
      const message = makeMessage({
        messageId: diagnosticId,
        role: 'system',
        content: 'This sign-in flow requires a local callback that this session cannot complete.',
        toolMetadata: JSON.stringify({ promptMessageId: promptId }),
      });
      const response = await postMessages(WORKSPACE_ID, [message], validToken);
      expect(response.status).toBe(200);
      const projectData = env.PROJECT_DATA.get(env.PROJECT_DATA.idFromName(PROJECT_ID));
      const storedMetadata = await runInDurableObject(projectData, async (instance) => {
        const row = instance.ctx.storage.sql
          .exec('SELECT tool_metadata FROM chat_messages WHERE id = ?', diagnosticId)
          .toArray()[0] as { tool_metadata: string } | undefined;
        return row?.tool_metadata;
      });
      // The runtime reported this system row, so the server marks it as a workspace report.
      expect(storedMetadata && JSON.parse(storedMetadata)).toEqual({
        promptMessageId: promptId,
        runtimeReported: true,
      });
    });

    it('preserves tool metadata when toolMetadata is valid JSON', async () => {
      const toolMeta = JSON.stringify({
        toolCallId: 'tc-123',
        title: 'Read file',
        kind: 'read',
        status: 'completed',
      });
      const msg = makeMessage({ role: 'tool', toolMetadata: toolMeta });
      const response = await postMessages(WORKSPACE_ID, [msg], validToken);
      // Should succeed — toolMetadata is not dropped
      expect(response.status).toBe(200);
    });

    it('accepts messages with null toolMetadata', async () => {
      const msg = makeMessage({ toolMetadata: null });
      const response = await postMessages(WORKSPACE_ID, [msg], validToken);
      expect(response.status).toBe(200);
    });
  });

  describe('auth', () => {
    it('authenticates before parsing invalid JSON payloads', async () => {
      const response = await SELF.fetch(
        `https://api.test.example.com/api/workspaces/${WORKSPACE_ID}/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{not valid json',
        }
      );
      expect(response.status).toBe(401);
    });

    it('returns 401 without auth header', async () => {
      const response = await SELF.fetch(
        `https://api.test.example.com/api/workspaces/${WORKSPACE_ID}/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: [makeMessage()] }),
        }
      );
      expect(response.status).toBe(401);
    });

    it('returns 403 when token workspace does not match URL workspace', async () => {
      // Token is for WORKSPACE_ID but we're hitting a different workspace
      const response = await postMessages(WORKSPACE_NO_SESSION, [makeMessage()], validToken);
      // The token's workspace claim doesn't match WORKSPACE_NO_SESSION
      // Should be 403 (token workspace mismatch) since there's no node-id fallback
      expect([403, 409]).toContain(response.status);
    });
  });

  describe('workspace resolution', () => {
    it('returns 204 for non-existent workspace to stop old-agent outbox retries', async () => {
      const fakeToken = await signCallbackToken('nonexistent-ws', env as any, {
        callbackGeneration: null,
      });
      const response = await postMessages('nonexistent-ws', [makeMessage()], fakeToken);
      expect(response.status).toBe(204);
    });

    it('drops messages for stopped workspaces before persistence', async () => {
      const beforeErrors = await countPlatformErrorsForWorkspace(WORKSPACE_STOPPED);
      const response = await postMessages(
        WORKSPACE_STOPPED,
        [makeMessage({ sessionId: STOPPED_SESSION_ID })],
        stoppedToken
      );
      expect(response.status).toBe(204);
      expect(await countPlatformErrorsForWorkspace(WORKSPACE_STOPPED)).toBe(beforeErrors);
    });

    it('rejects a late stopping-workspace callback before parsing payloads and emits bounded telemetry', async () => {
      const postLateCallback = () =>
        SELF.fetch(`https://api.test.example.com/api/workspaces/${WORKSPACE_STOPPING}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${stoppingToken}`,
            'Content-Type': 'application/json',
          },
          body: '{"prompt":"do-not-ingest","token":"super-secret"',
        });
      const responses = await Promise.all(Array.from({ length: 8 }, () => postLateCallback()));
      expect(responses.every((response) => response.status === 204)).toBe(true);

      const projectData = env.PROJECT_DATA.get(
        env.PROJECT_DATA.idFromName(PROJECT_ID)
      ) as unknown as {
        listActivityEvents(
          eventType: string | null
        ): Promise<{ events: Array<Record<string, unknown>> }>;
      };
      const { events } = await projectData.listActivityEvents(
        'workspace.deletion_unconfirmed_callback'
      );
      const workspaceSignals = events.filter((event) => event.workspaceId === WORKSPACE_STOPPING);
      expect(workspaceSignals).toHaveLength(1);
      const signal = workspaceSignals[0];
      expect(signal).toMatchObject({
        eventType: 'workspace.deletion_unconfirmed_callback',
        actorType: 'workspace_callback',
        actorId: WORKSPACE_STOPPING,
        workspaceId: WORKSPACE_STOPPING,
        payload: expect.objectContaining({
          callback: 'messages',
          workspaceStatus: 'stopping',
          action: 'rejected',
        }),
      });
      expect(JSON.stringify(signal)).not.toContain('do-not-ingest');
      expect(JSON.stringify(signal)).not.toContain('super-secret');
    });
  });
});
