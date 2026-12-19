/** Browser replies → real durable alarm/adapter → VM HTTP, including a replacement workspace. */
import {
  type DurabilityFoundationHooks,
  processPromptDeliveryAlarm,
} from '@simple-agent-manager/project-data/internal/do/durability-foundation';
import { nudgePromptDeliveriesForTarget } from '@simple-agent-manager/project-data/internal/do/prompt-delivery';
import { runInDurableObject, SELF } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { invalidateAdminSettings } from '../../src/services/admin-settings';
import {
  acceptedPromptResponse,
  versionedPromptCapabilities,
} from '../helpers/vm-prompt-delivery-fixtures';
import { callTool, fetchMock, post, seed, type Seeded, testEnv } from './helpers/inbox-harness';
import { seedAgentSession, seedWorkspace } from './helpers/seed-d1';

async function drain(s: Seeded) {
  await runInDurableObject(s.project, async (_instance, state) => {
    const pending: Promise<unknown>[] = [];
    const hooks: DurabilityFoundationHooks = {
      getProjectId: () => s.projectId,
      transactionSync: (fn) => state.storage.transactionSync(fn),
      waitUntil: (p) => {
        pending.push(p);
      },
      recalculateAlarm: async () => {},
      scheduleSummarySync: () => {},
      broadcastEvent: () => {},
      armIdleCleanup: () => {},
      nudgeDeliveries: (id) => nudgePromptDeliveriesForTarget(state.storage.sql, id),
    };
    processPromptDeliveryAlarm(state.storage.sql, testEnv, hooks);
    await Promise.all(pending);
  });
}

describe('inbox replies reach the current turn', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([false, true])(
    'delivers an idle reply once, then steers a second mid-turn reply (recreate=%s)',
    async (recreate) => {
      const s = await seed();
      let workspace = s.workspaceId;
      let agent = s.agentSessionId;
      let busy = false;
      const received: { id: string; prompt: string; workspace: string }[] = [];
      const capabilities = {
        ...versionedPromptCapabilities('inbox-runtime'),
        steering: {
          supported: true,
          interruptionSafe: true,
          version: 1,
          lookup: true,
          states: ['injected', 'not_consumed'],
        },
      };
      fetchMock.mockReset();
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/agent-capabilities')) return Response.json(capabilities);
        if (url.endsWith('/steer')) {
          expect(url).toContain(workspace);
          expect(url).toContain(agent);
          const body = JSON.parse(String(init?.body));
          if (busy) received.push({ id: body.deliveryId, prompt: body.prompt, workspace });
          const state = busy ? 'injected' : 'not_consumed';
          return Response.json({
            status: state,
            sessionId: agent,
            receipt: {
              deliveryId: body.deliveryId,
              state,
              reason: busy ? 'injected' : 'no_running_turn',
              runtimeIdentity: 'inbox-runtime',
              promptEpoch: busy ? 1 : null,
              acceptedAt: Date.now(),
              completedAt: Date.now(),
            },
          });
        }
        if (url.endsWith('/prompt')) {
          const body = JSON.parse(String(init?.body));
          if (busy)
            return Response.json(
              {
                status: 'not_ready',
                sessionId: agent,
                receipt: {
                  deliveryId: body.deliveryId,
                  state: 'not_found',
                  runtimeIdentity: 'inbox-runtime',
                  acceptedAt: null,
                  completedAt: null,
                },
              },
              { status: 409 }
            );
          received.push({ id: body.deliveryId, prompt: body.prompt, workspace });
          return Response.json(
            acceptedPromptResponse(agent, body.deliveryId, 'inbox-runtime', Date.now())
          );
        }
        return Response.json({ ok: true });
      });
      vi.stubGlobal('fetch', fetchMock);
      const filed = await callTool(s.token, 'inbox_write', {
        method: 'ask',
        title: 'Release question',
      });
      const ref = (filed.inboxItem as { ref: string }).ref;
      const reply = async (content: string) => {
        const result = await post(
          `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(ref)}/reply`,
          s.ownerCookie,
          { content }
        );
        expect(result.status, JSON.stringify(result.body)).toBe(202);
        return String(result.body.deliveryId);
      };
      const first = await reply('First reply');
      // Idle steering falls back once to the prompt lane.
      await drain(s);
      await drain(s);
      await drain(s);
      expect(received.map((r) => r.id)).toEqual([first]);
      expect(received[0]?.prompt).toContain(`Reply message id: ${first}`);
      const handled = await callTool(s.token, 'inbox_write', {
        method: 'respond',
        ref,
        body: 'Handled',
        replyMessageId: first,
      });
      expect(handled.error).toBeUndefined();
      if (recreate) {
        const node = await testEnv.DATABASE.prepare('SELECT node_id FROM workspaces WHERE id = ?')
          .bind(workspace)
          .first<{ node_id: string }>();
        await testEnv.DATABASE.prepare(
          "UPDATE workspaces SET chat_session_id = NULL, status = 'deleted' WHERE id = ?"
        )
          .bind(workspace)
          .run();
        workspace = `${workspace}-replacement`;
        agent = `${agent}-replacement`;
        await seedWorkspace(workspace, node!.node_id, s.ownerId, {
          projectId: s.projectId,
          chatSessionId: s.chatSessionId,
          status: 'running',
        });
        await seedAgentSession(agent, workspace, s.ownerId, { status: 'running' });
        await s.project.linkSessionToWorkspace(s.chatSessionId, workspace);
      }
      busy = true;
      const second = await reply('Second reply');
      await drain(s);
      await drain(s);
      await drain(s);
      expect(received.map((r) => r.id)).toEqual([first, second]);
      expect(received[1]).toMatchObject({ workspace });
      expect(received[1]?.prompt).toContain(`Reply message id: ${second}`);
      await drain(s);
      expect(received).toHaveLength(2);
      const ledger = await testEnv.DATABASE.prepare(
        'SELECT delivery_state FROM inbox_replies WHERE message_id = ?'
      )
        .bind(second)
        .first<{ delivery_state: string }>();
      expect(ledger?.delivery_state).toBe('delivered');
    }
  );
});

describe('undelivered reply visibility', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await testEnv.DATABASE.prepare('DELETE FROM platform_settings WHERE key = ?')
      .bind('inbox.replyDeliveryWaitMinutes')
      .run();
    invalidateAdminSettings(testEnv);
  });

  it('returns an overdue reply to list/count/detail and preserves recovery IDs', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const s = await seed();
    const filed = await callTool(s.token, 'inbox_write', {
      method: 'ask',
      title: 'Delivery visibility',
    });
    const ref = (filed.inboxItem as { ref: string }).ref;
    const path = `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(ref)}`;
    const sent = await post(`${path}/reply`, s.ownerCookie, { content: 'Please reconsider' });
    expect(sent.status).toBe(202);
    const id = String(sent.body.deliveryId);
    const { get } = await import('./helpers/inbox-harness');
    expect(
      (await get<{ item: { withAgent: boolean } }>(path, s.ownerCookie)).body.item.withAgent
    ).toBe(true);
    const initialCount = await get<{ needsYou: number; nextReplyCheckInMs?: number }>(
      `/api/projects/${s.projectId}/inbox/count`,
      s.ownerCookie
    );
    expect(initialCount.body.needsYou).toBe(0);
    expect(initialCount.body.nextReplyCheckInMs).toBeGreaterThan(0);
    await testEnv.DATABASE.prepare(
      'INSERT INTO platform_settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    )
      .bind('inbox.replyDeliveryWaitMinutes', '0')
      .run();
    invalidateAdminSettings(testEnv);
    expect(
      (await get<{ item: { withAgent: boolean } }>(path, s.ownerCookie)).body.item.withAgent
    ).toBe(false);
    await testEnv.DATABASE.prepare('DELETE FROM platform_settings WHERE key = ?')
      .bind('inbox.replyDeliveryWaitMinutes')
      .run();
    invalidateAdminSettings(testEnv);
    // Advance the immutable acceptance clock beyond the default two-minute wait.
    await testEnv.DATABASE.prepare('UPDATE inbox_replies SET replied_at = ? WHERE message_id = ?')
      .bind(Date.now() - 3 * 60_000, id)
      .run();
    const detail = await get<{
      item: { withAgent: boolean; latestReply: { deliveryState: string } };
    }>(path, s.ownerCookie);
    expect(detail.body.item).toMatchObject({
      withAgent: false,
      latestReply: { deliveryState: 'pending' },
    });
    const list = await get<{ items: { ref: string }[] }>(
      `/api/projects/${s.projectId}/inbox`,
      s.ownerCookie
    );
    expect(list.body.items.map((item) => item.ref)).toContain(ref);
    const count = await get<{ needsYou: number }>(
      `/api/projects/${s.projectId}/inbox/count`,
      s.ownerCookie
    );
    expect(count.body.needsYou).toBe(1);
    expect(count.body).not.toHaveProperty('nextReplyCheckInMs');
    const read = await callTool(s.token, 'inbox_read', { method: 'get', ref });
    expect(read.item).toMatchObject({ withAgent: false, pendingReplyIds: [id] });
    const refusalResponse = await SELF.fetch(`https://api.${testEnv.BASE_DOMAIN}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'refusal',
        method: 'tools/call',
        params: {
          name: 'inbox_write',
          arguments: { method: 'respond', ref, body: 'Missing header' },
        },
      }),
    });
    const refused = await refusalResponse.json();
    expect(JSON.stringify(refused)).toContain(id);
    expect(JSON.stringify(refused)).toContain('inbox_read get');
    // Positive receipt evidence keeps a genuinely delivered reply with the agent beyond the bound.
    await testEnv.DATABASE.prepare(
      "UPDATE inbox_replies SET delivery_state = 'delivered' WHERE message_id = ?"
    )
      .bind(id)
      .run();
    expect(
      (await get<{ item: { withAgent: boolean } }>(path, s.ownerCookie)).body.item.withAgent
    ).toBe(true);
    expect(
      (await get<{ needsYou: number }>(`/api/projects/${s.projectId}/inbox/count`, s.ownerCookie))
        .body.needsYou
    ).toBe(0);
  });
});

describe('failed reply delivery', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('surfaces a rejected steer immediately without consuming the reply', async () => {
    const s = await seed();
    const caps = {
      ...versionedPromptCapabilities('failure-runtime'),
      steering: {
        supported: true,
        interruptionSafe: true,
        version: 1,
        lookup: true,
        states: ['not_consumed', 'injected'],
      },
    };
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/agent-capabilities')) return Response.json(caps);
      if (String(input).endsWith('/steer')) {
        const body = JSON.parse(String(init?.body));
        return Response.json(
          {
            status: 'conflict',
            sessionId: s.agentSessionId,
            receipt: {
              deliveryId: body.deliveryId,
              state: 'not_consumed',
              runtimeIdentity: 'failure-runtime',
              promptEpoch: null,
              acceptedAt: null,
              completedAt: null,
            },
          },
          { status: 409 }
        );
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    const filed = await callTool(s.token, 'inbox_write', { method: 'ask', title: 'Failed steer' });
    const ref = (filed.inboxItem as { ref: string }).ref;
    const sent = await post(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(ref)}/reply`,
      s.ownerCookie,
      { content: 'Please reconsider' }
    );
    expect(sent.status).toBe(202);
    await drain(s);
    const read = await callTool(s.token, 'inbox_read', { method: 'get', ref });
    expect(read.item).toMatchObject({ withAgent: false, pendingReplyIds: [sent.body.deliveryId] });
    const { get } = await import('./helpers/inbox-harness');
    const detail = await get<{
      item: { withAgent: boolean; latestReply: { deliveryState: string } };
    }>(`/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(ref)}`, s.ownerCookie);
    expect(detail.body.item).toMatchObject({
      withAgent: false,
      latestReply: { deliveryState: 'failed' },
    });
  });
});

describe('terminal delivery writers update visibility', () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([
    'ttl',
    'attempts',
    'task_cancel',
    'mailbox_cancel',
    'sender_revoke',
    'sender_renew_expired',
  ] as const)('surfaces %s without waiting for the pending bound', async (trigger) => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const s = await seed();
    if (trigger === 'sender_revoke' || trigger === 'sender_renew_expired') {
      await s.project.createSessionAccessGrant({
        sessionId: s.chatSessionId,
        granteeUserId: s.colleagueId,
        grantedByUserId: s.ownerId,
        durationMinutes: 30,
        maxActiveGrants: 5,
      });
    }
    const filed = await callTool(s.token, 'inbox_write', {
      method: 'ask',
      title: `Terminal ${trigger}`,
    });
    const ref = (filed.inboxItem as { ref: string }).ref;
    if (trigger === 'sender_revoke' || trigger === 'sender_renew_expired') {
      // A shared question lets the granted colleague reply through the real browser route.
      await testEnv.DATABASE.prepare(
        "UPDATE asks SET assignee_kind = 'team', assignee_user_id = NULL WHERE id = ?"
      )
        .bind(ref.slice('ask:'.length))
        .run();
    }
    const sent = await post(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(ref)}/reply`,
      trigger === 'sender_revoke' || trigger === 'sender_renew_expired'
        ? s.colleagueCookie
        : s.ownerCookie,
      { content: 'Please reconsider' }
    );
    expect(sent.status).toBe(202);
    const id = String(sent.body.deliveryId);
    if (trigger === 'ttl' || trigger === 'attempts') {
      await runInDurableObject(s.project, async (_instance, state) => {
        state.storage.sql.exec(
          trigger === 'ttl'
            ? 'UPDATE session_inbox SET expires_at = 0 WHERE id = ?'
            : 'UPDATE session_inbox SET delivery_attempts = 100000 WHERE id = ?',
          id
        );
      });
      await drain(s);
    } else if (trigger === 'task_cancel') {
      expect(await s.project.cancelUnissuedSessionPrompts(s.chatSessionId, s.taskId)).toMatchObject(
        { matched: true }
      );
    } else if (trigger === 'mailbox_cancel') {
      expect(await s.project.cancelMailboxMessage(id)).toBe(true);
    } else if (trigger === 'sender_renew_expired') {
      await runInDurableObject(s.project, async (_instance, state) => {
        state.storage.sql.exec(
          'UPDATE chat_session_access_grants SET expires_at = 0 WHERE session_id = ? AND grantee_user_id = ?',
          s.chatSessionId,
          s.colleagueId
        );
      });
      await s.project.createSessionAccessGrant({
        sessionId: s.chatSessionId,
        granteeUserId: s.colleagueId,
        grantedByUserId: s.ownerId,
        durationMinutes: 30,
        maxActiveGrants: 5,
      });
    } else {
      await s.project.revokeSessionAccessGrant({
        sessionId: s.chatSessionId,
        granteeUserId: s.colleagueId,
        actorUserId: s.ownerId,
      });
    }
    // RPC waitUntil projections run after the canonical transaction, so wait on the durable write.
    await vi.waitFor(async () => {
      const row = await testEnv.DATABASE.prepare(
        'SELECT delivery_state FROM inbox_replies WHERE message_id = ?'
      )
        .bind(id)
        .first<{ delivery_state: string }>();
      expect(row?.delivery_state).toBe('failed');
    });
    const read = await callTool(s.token, 'inbox_read', { method: 'get', ref });
    expect(read.item).toMatchObject({ withAgent: false, pendingReplyIds: [id] });
  });
});
