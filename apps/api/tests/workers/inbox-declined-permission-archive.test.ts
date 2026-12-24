/**
 * A permission declined by an inbox reply stays listed until the person archives it (0279).
 * Real browser routes → operations → D1 / ProjectData / interaction store, plus the real MCP
 * agent tools: the request comes from the VM callback route, the decline from the reply route,
 * the agent's response from `inbox_write respond`, and the archive from the archive route.
 */
import type {
  InboxCountResponse,
  InboxItemResponse,
  InboxListResponse,
} from '@simple-agent-manager/shared';
import { runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { acpInteractionCallbackRoute } from '../../src/routes/projects/acp-interaction-callback';
import { signCallbackToken } from '../../src/services/jwt';
import {
  callTool,
  fetchMock,
  get,
  post,
  seed,
  type Seeded,
  testEnv,
} from './helpers/inbox-harness';

/** The summary index is written on a debounce; flush it the way the timer would. */
async function syncSummaries(s: Seeded) {
  await runInDurableObject(s.project, async (instance) => {
    await (instance as unknown as { runSummarySyncLocked(): Promise<void> }).runSummarySyncLocked();
  });
}

const RUNTIME_IDENTITY = 'declined-permission-runtime';

function itemPath(s: Seeded, ref: string) {
  return `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(ref)}`;
}

async function needsYou(s: Seeded) {
  const list = await get<InboxListResponse>(`/api/projects/${s.projectId}/inbox`, s.ownerCookie);
  expect(list.status).toBe(200);
  const count = await get<InboxCountResponse>(
    `/api/projects/${s.projectId}/inbox/count`,
    s.ownerCookie
  );
  expect(count.status).toBe(200);
  return { refs: list.body.items.map((item) => item.ref), count: count.body.needsYou };
}

function interactionStore(s: Seeded) {
  return testEnv.INTERACTION_STORE.get(
    testEnv.INTERACTION_STORE.idFromName(`${s.projectId}/${s.chatSessionId}`)
  );
}

/** Run the interaction store's alarms (delivery and marker settlement), then the summary sync. */
async function settle(s: Seeded) {
  for (let i = 0; i < 3; i += 1) await runDurableObjectAlarm(interactionStore(s));
  await syncSummaries(s);
}

/** A live permission request through the real VM callback route; returns its inbox ref. */
async function requestPermission(s: Seeded, name: string): Promise<string> {
  const interactionId = crypto.randomUUID();
  const callbackToken = await signCallbackToken(s.workspaceId, testEnv, {
    callbackGeneration: null,
  });
  const callbacks = new Hono<{ Bindings: Env }>();
  callbacks.onError(handleAppError);
  callbacks.route('/api/projects', acpInteractionCallbackRoute);
  const created = await callbacks.request(
    `/api/projects/${s.projectId}/workspaces/${s.workspaceId}/acp-interactions`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${callbackToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocolVersion: 1,
        interactionId,
        generation: crypto.randomUUID(),
        runtimeIdentity: RUNTIME_IDENTITY,
        agentSessionId: s.agentSessionId,
        kind: 'permission',
        payloadHash: 'c'.repeat(64),
        detail: {
          permissionName: name,
          options: [
            { id: 'allow', kind: 'allow_once', name: 'Allow once' },
            { id: 'decline', kind: 'reject_once', name: 'Decline once' },
          ],
        },
        safeSummary: { toolCallId: `${name}-tool`, optionCount: 2 },
        deadlineAt: Date.now() + 60_000,
      }),
    },
    testEnv
  );
  expect(created.status).toBe(201);
  await settle(s);
  const markerId = await runInDurableObject(
    interactionStore(s),
    async (_instance, state) =>
      state.storage.sql
        .exec(
          'SELECT attention_marker_id FROM interactions WHERE interaction_id = ?',
          interactionId
        )
        .one().attention_marker_id as string
  );
  return `attention:${s.chatSessionId}:${markerId}`;
}

/** Decline by replying, then let the agent respond, which brings it back to "needs you". */
async function declineAndRespond(s: Seeded, ref: string) {
  const reply = await post(`${itemPath(s, ref)}/reply`, s.ownerCookie, {
    content: 'Not this way, run the read-only check instead.',
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(202);
  await settle(s);
  expect((await needsYou(s)).refs).not.toContain(ref);
  await callTool(s.token, 'inbox_write', {
    method: 'respond',
    ref,
    body: 'Done, I ran it in a simpler form.',
    replyMessageId: reply.body.messageId,
  });
}

/** The agent's `inbox_write respond`, returning the tool's error text when it refuses. */
async function agentRespondError(s: Seeded, ref: string): Promise<string | null> {
  const response = await SELF.fetch(`https://api.${testEnv.BASE_DOMAIN}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'respond-after-archive',
      method: 'tools/call',
      params: { name: 'inbox_write', arguments: { method: 'respond', ref, body: 'Still here?' } },
    }),
  });
  const body = await response.json<{
    error?: { message?: string };
    result?: { isError?: boolean; content?: { text: string }[] };
  }>();
  if (body.error) return body.error.message ?? 'error';
  if (body.result?.isError) return body.result.content?.[0]?.text ?? 'error';
  return null;
}

/**
 * The VM agent edge: it advertises the permission bridge and consumes the declined answer, the
 * way a live runtime does, so the interaction settles and its inbox marker resolves. Anything
 * else (prompt delivery of the reply) gets a plain acknowledgement, as in the other inbox suites.
 */
async function vmAgent(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.endsWith('/agent-capabilities'))
    return Response.json({
      protocolVersion: 1,
      runtimeIdentity: RUNTIME_IDENTITY,
      promptReceipts: {
        supported: true,
        lookup: true,
        states: ['accepted', 'in_flight', 'completed', 'not_found', 'ambiguous'],
      },
      interactions: { supported: true, version: 1, answerEndpoint: true, permissionBridge: true },
      checkpointRollover: {
        supported: true,
        automatic: false,
        states: [],
        defaultGraceMs: 30_000,
        maxGraceMs: 120_000,
        operationTimeoutMs: 120_000,
      },
    });
  const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : null);
  const body = typeof raw === 'string' ? (JSON.parse(raw) as Record<string, unknown>) : null;
  if (body && 'decision' in body)
    return Response.json({
      status: 'consumed',
      interactionId: body.interactionId,
      generation: body.generation,
      runtimeIdentity: RUNTIME_IDENTITY,
    });
  return Response.json({ ok: true });
}

describe('archiving a permission declined by an inbox reply', () => {
  beforeEach(() => {
    testEnv.ACP_INTERACTIONS_ENABLED = 'true';
    fetchMock.mockReset();
    fetchMock.mockImplementation(vmAgent);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    delete testEnv.ACP_INTERACTIONS_ENABLED;
    vi.unstubAllGlobals();
  });

  it('leaves needs-you and the badge, lists as archived, and closes the item', async () => {
    const s = await seed();
    const ref = await requestPermission(s, 'Read report files');
    await declineAndRespond(s, ref);

    // The incident: back in "needs you" for good, as a done permission.
    const before = await needsYou(s);
    expect(before.refs).toEqual([ref]);
    expect(before.count).toBe(1);
    const stuck = await get<InboxItemResponse>(itemPath(s, ref), s.ownerCookie);
    expect(stuck.body.item).toMatchObject({ kind: 'permission', status: 'done', canReply: true });

    const archived = await post(`${itemPath(s, ref)}/archive`, s.ownerCookie);
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(archived.body).toMatchObject({ ref, outcome: 'archived', agentNotified: false });

    expect(await needsYou(s)).toEqual({ refs: [], count: 0 });
    const list = await get<InboxListResponse>(
      `/api/projects/${s.projectId}/inbox?filter=archived`,
      s.ownerCookie
    );
    expect(list.body.items).toEqual([
      expect.objectContaining({ ref, kind: 'permission', status: 'archived', withAgent: false }),
    ]);
    const detail = await get<InboxItemResponse>(itemPath(s, ref), s.ownerCookie);
    expect(detail.body.item).toMatchObject({ status: 'archived', canReply: false });

    // Closed like an archived ask: no second archive, no reply, no agent response.
    expect((await post(`${itemPath(s, ref)}/archive`, s.ownerCookie)).status).toBe(409);
    const reply = await post(`${itemPath(s, ref)}/reply`, s.ownerCookie, { content: 'Again?' });
    expect(reply.status).toBe(409);
    expect(await agentRespondError(s, ref)).toMatch(/not found/i);
  });

  it('archives only the declined permission it names', async () => {
    const s = await seed();
    const first = await requestPermission(s, 'First request');
    await declineAndRespond(s, first);
    const second = await requestPermission(s, 'Second request');
    await declineAndRespond(s, second);
    expect((await needsYou(s)).refs.sort()).toEqual([first, second].sort());

    expect((await post(`${itemPath(s, first)}/archive`, s.ownerCookie)).status).toBe(200);

    // The other declined permission is untouched and can still be answered and archived.
    expect(await needsYou(s)).toEqual({ refs: [second], count: 1 });
    const other = await get<InboxItemResponse>(itemPath(s, second), s.ownerCookie);
    expect(other.body.item).toMatchObject({ status: 'done', canReply: true });
    expect(await agentRespondError(s, second)).toBeNull();
    const rows = await testEnv.DATABASE.prepare(
      'SELECT item_ref, archived_at FROM inbox_replies WHERE project_id = ? AND permission_rejected = 1'
    )
      .bind(s.projectId)
      .all<{ item_ref: string; archived_at: number | null }>();
    expect(
      Object.fromEntries(rows.results.map((row) => [row.item_ref, row.archived_at !== null]))
    ).toEqual({ [first]: true, [second]: false });
  });

  it('still leaves a live permission answerable in its chat when archived', async () => {
    const s = await seed();
    const ref = await requestPermission(s, 'Live request');
    expect((await needsYou(s)).refs).toEqual([ref]);
    const archived = await post(`${itemPath(s, ref)}/archive`, s.ownerCookie);
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    await syncSummaries(s);
    expect(await needsYou(s)).toEqual({ refs: [], count: 0 });
    const rows = await testEnv.DATABASE.prepare(
      'SELECT COUNT(*) AS n FROM inbox_replies WHERE project_id = ?'
    )
      .bind(s.projectId)
      .first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });
});
