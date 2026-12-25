/**
 * A permission declined by an inbox reply stays listed until the person archives it (0280).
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
import { webOperationContext } from '../../src/operation-ports';
import { acpInteractionCallbackRoute } from '../../src/routes/projects/acp-interaction-callback';
import { signCallbackToken } from '../../src/services/jwt';
import { versionedPromptCapabilities } from '../helpers/vm-prompt-delivery-fixtures';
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
      ...versionedPromptCapabilities(RUNTIME_IDENTITY),
      interactions: { supported: true, version: 1, answerEndpoint: true, permissionBridge: true },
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

/** Writes a declined-permission ledger row directly, as a concurrent writer would. */
function plantRejection(
  projectId: string,
  ref: string,
  userId: string,
  messageId: string,
  archivedAt: number | null
) {
  return testEnv.DATABASE.prepare(
    `INSERT INTO inbox_replies (project_id, item_ref, user_id, message_id, replied_at, permission_rejected, archived_at)
     VALUES (?, ?, ?, ?, ?, 1, ?)`
  )
    .bind(projectId, ref, userId, messageId, Date.now(), archivedAt)
    .run();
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
    // The list row is what the web Archive button reads (`canArchiveItem`).
    const row = await get<InboxListResponse>(`/api/projects/${s.projectId}/inbox`, s.ownerCookie);
    expect(row.body.items[0]).toMatchObject({
      ref,
      kind: 'permission',
      status: 'done',
      canAct: false,
      canReply: true,
    });

    const archivedFrom = Date.now();
    const archived = await post(`${itemPath(s, ref)}/archive`, s.ownerCookie);
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(archived.body).toMatchObject({ ref, outcome: 'archived', agentNotified: false });

    expect(await needsYou(s)).toEqual({ refs: [], count: 0 });
    const list = await get<InboxListResponse>(
      `/api/projects/${s.projectId}/inbox?filter=archived`,
      s.ownerCookie
    );
    expect(list.body.items).toEqual([
      expect.objectContaining({
        ref,
        kind: 'permission',
        status: 'archived',
        withAgent: false,
        canReply: false,
      }),
    ]);
    // Listed by when it was archived, like every archived item.
    expect(Date.parse(list.body.items[0]!.activityAt!)).toBeGreaterThanOrEqual(archivedFrom);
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

  it('archives a live permission through its own path, writing no reply ledger', async () => {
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

  it('an archive made while the decline is still settling sticks', async () => {
    const s = await seed();
    const ref = await requestPermission(s, 'Settling request');
    const reply = await post(`${itemPath(s, ref)}/reply`, s.ownerCookie, {
      content: 'No, use the read-only check.',
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(202);
    // Still open: the decline has not settled, so the archive takes the live permission path.
    const open = await get<InboxItemResponse>(itemPath(s, ref), s.ownerCookie);
    expect(open.body.item.status).toBe('open');
    const archived = await post(`${itemPath(s, ref)}/archive`, s.ownerCookie);
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    await settle(s);
    const detail = await get<InboxItemResponse>(itemPath(s, ref), s.ownerCookie);
    expect(detail.body.item).toMatchObject({ status: 'archived', canReply: false });
    // The agent can no longer bring it back by responding.
    expect(await agentRespondError(s, ref)).toMatch(/not found/i);
    expect(await needsYou(s)).toEqual({ refs: [], count: 0 });
  });

  it('an archive whose ledger stamp failed can be retried to completion, once', async () => {
    const s = await seed();
    const ref = await requestPermission(s, 'Stamp-failure request');
    const reply = await post(`${itemPath(s, ref)}/reply`, s.ownerCookie, {
      content: 'No, not that one.',
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(202);
    expect((await post(`${itemPath(s, ref)}/archive`, s.ownerCookie)).status).toBe(200);
    // The interaction archive committed; the D1 stamp after it did not.
    await testEnv.DATABASE.prepare(
      'UPDATE inbox_replies SET archived_at = NULL WHERE project_id = ? AND item_ref = ?'
    )
      .bind(s.projectId, ref)
      .run();

    const retried = await post(`${itemPath(s, ref)}/archive`, s.ownerCookie);
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    const unstamped = await testEnv.DATABASE.prepare(
      'SELECT COUNT(*) AS n FROM inbox_replies WHERE project_id = ? AND item_ref = ? AND archived_at IS NULL'
    )
      .bind(s.projectId, ref)
      .first<{ n: number }>();
    expect(unstamped?.n).toBe(0);
    // A completed archive stays refused.
    expect((await post(`${itemPath(s, ref)}/archive`, s.ownerCookie)).status).toBe(409);

    await settle(s);
    const detail = await get<InboxItemResponse>(itemPath(s, ref), s.ownerCookie);
    expect(detail.body.item.status).toBe('archived');
    expect(await needsYou(s)).toEqual({ refs: [], count: 0 });
  });

  it('a live-permission archive that finds its decline already archived is a conflict', async () => {
    const s = await seed();
    const ref = await requestPermission(s, 'Concurrent archive request');
    const reply = await post(`${itemPath(s, ref)}/reply`, s.ownerCookie, {
      content: 'Not now.',
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(202);
    // A concurrent archive of the settled decline stamped every row first.
    await testEnv.DATABASE.prepare(
      'UPDATE inbox_replies SET archived_at = ? WHERE project_id = ? AND item_ref = ?'
    )
      .bind(Date.now(), s.projectId, ref)
      .run();
    const open = await get<InboxItemResponse>(itemPath(s, ref), s.ownerCookie);
    expect(open.body.item.status).toBe('open');

    const archived = await post(`${itemPath(s, ref)}/archive`, s.ownerCookie);
    expect(archived.status, JSON.stringify(archived.body)).toBe(409);
  });

  it('a follow-up reply adds a rejection row, and the archive closes them all', async () => {
    const s = await seed();
    const ref = await requestPermission(s, 'Follow-up request');
    await declineAndRespond(s, ref);
    const again = await post(`${itemPath(s, ref)}/reply`, s.ownerCookie, {
      content: 'And please note why in the log.',
    });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    await settle(s);
    await callTool(s.token, 'inbox_write', {
      method: 'respond',
      ref,
      body: 'Noted.',
      replyMessageId: again.body.messageId,
    });
    expect((await needsYou(s)).refs).toEqual([ref]);

    expect((await post(`${itemPath(s, ref)}/archive`, s.ownerCookie)).status).toBe(200);
    const rows = await testEnv.DATABASE.prepare(
      'SELECT archived_at FROM inbox_replies WHERE project_id = ? AND item_ref = ?'
    )
      .bind(s.projectId, ref)
      .all<{ archived_at: number | null }>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results.every((row) => row.archived_at !== null)).toBe(true);
    expect(await agentRespondError(s, ref)).toMatch(/not found/i);
    expect(await needsYou(s)).toEqual({ refs: [], count: 0 });
  });

  it('archives through the sam_inbox_archive operation (Connector and MCP)', async () => {
    const s = await seed();
    const ref = await requestPermission(s, 'Operation request');
    await declineAndRespond(s, ref);
    const { samInboxArchive } = await import('@simple-agent-manager/operations');
    const ctx = webOperationContext(
      { env: testEnv, req: { header: () => undefined }, executionCtx: { waitUntil: () => {} } },
      s.ownerId
    );
    const result = await samInboxArchive.run(ctx, {
      projectId: s.projectId,
      ref,
      requestKey: crypto.randomUUID(),
    });
    expect(result).toMatchObject({ ref, outcome: 'archived' });
    expect(await needsYou(s)).toEqual({ refs: [], count: 0 });
  });

  it("only the chat writer can archive, and only their project's rows are touched", async () => {
    const s = await seed();
    const other = await seed();
    const ref = await requestPermission(s, 'Scoped request');
    await declineAndRespond(s, ref);
    // Rows in another project under the same ref: one archived, one not.
    const plant = (messageId: string, archivedAt: number | null) =>
      plantRejection(other.projectId, ref, other.ownerId, messageId, archivedAt);
    await plant('foreign-archived', Date.now());
    await plant('foreign-open', null);

    // Another project's archived row does not close this one.
    expect((await needsYou(s)).refs).toEqual([ref]);
    const before = await get<InboxItemResponse>(itemPath(s, ref), s.ownerCookie);
    expect(before.body.item.status).toBe('done');
    expect(await agentRespondError(s, ref)).toBeNull();

    // A project member who cannot write to the owner's chat cannot archive it.
    const refused = await post(`${itemPath(s, ref)}/archive`, s.colleagueCookie);
    expect(refused.status).toBe(404);
    const mine = () =>
      testEnv.DATABASE.prepare(
        'SELECT archived_at FROM inbox_replies WHERE project_id = ? AND item_ref = ?'
      )
        .bind(s.projectId, ref)
        .first<{ archived_at: number | null }>();
    expect((await mine())?.archived_at).toBeNull();

    // The owner can; the other project's unarchived row stays as it was.
    expect((await post(`${itemPath(s, ref)}/archive`, s.ownerCookie)).status).toBe(200);
    expect((await mine())?.archived_at).not.toBeNull();
    const foreign = await testEnv.DATABASE.prepare(
      'SELECT archived_at FROM inbox_replies WHERE project_id = ? AND message_id = ?'
    )
      .bind(other.projectId, 'foreign-open')
      .first<{ archived_at: number | null }>();
    expect(foreign?.archived_at).toBeNull();
  });

  it('a reply that loses the race with an archive is refused at its insert', async () => {
    const s = await seed();
    const ref = await requestPermission(s, 'Racing request');
    // An archive committed after this reply's actable check, before its ledger insert: the item
    // still reads open (its marker is unresolved), and an archived ledger row exists for it.
    await plantRejection(s.projectId, ref, s.colleagueId, 'earlier-decline', Date.now());
    const open = await get<InboxItemResponse>(itemPath(s, ref), s.ownerCookie);
    expect(open.body.item.status).toBe('open');
    const reply = await post(`${itemPath(s, ref)}/reply`, s.ownerCookie, { content: 'Too late?' });
    expect(reply.status, JSON.stringify(reply.body)).toBe(409);
    const mine = await testEnv.DATABASE.prepare(
      'SELECT COUNT(*) AS n FROM inbox_replies WHERE project_id = ? AND item_ref = ? AND user_id = ?'
    )
      .bind(s.projectId, ref, s.ownerId)
      .first<{ n: number }>();
    expect(mine?.n).toBe(0);
  });
});
