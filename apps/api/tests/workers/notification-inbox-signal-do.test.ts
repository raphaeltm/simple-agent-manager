/**
 * The per-user NotificationService tells open tabs when their inbox changed (`inbox.changed`),
 * and the runtime answers keepalive pings without waking it. Enters through a real hibernatable
 * WebSocket on the DO, as `GET /api/notifications/ws` connects one.
 */
import { NOTIFICATION_WS_PING, NOTIFICATION_WS_PONG } from '@simple-agent-manager/shared';
import { signalInboxChanged } from '@simple-agent-manager/worker-core';
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import type { NotificationService } from '../../src/durable-objects/notification';

type Frame = { type: string } & Record<string, unknown>;

function stub(userId: string): DurableObjectStub<NotificationService> {
  return env.NOTIFICATION.get(
    env.NOTIFICATION.idFromName(userId)
  ) as DurableObjectStub<NotificationService>;
}

async function connect(notification: DurableObjectStub<NotificationService>) {
  const response = await notification.fetch('https://do/ws', { headers: { Upgrade: 'websocket' } });
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  ws.accept();
  const frames: Frame[] = [];
  const raw: string[] = [];
  ws.addEventListener('message', (event) => {
    raw.push(event.data as string);
    frames.push(JSON.parse(event.data as string) as Frame);
  });
  return { ws, frames, raw };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

const inboxFrames = (frames: Frame[]) => frames.filter((f) => f.type === 'inbox.changed');

describe('NotificationService inbox.changed', () => {
  it('an update-typed notification that files an inbox item signals the inbox', async () => {
    const userId = `inbox-signal-${crypto.randomUUID()}`;
    const notification = stub(userId);
    const { ws, frames } = await connect(notification);

    await notification.createNotification(userId, {
      projectId: 'p1',
      type: 'error',
      urgency: 'high',
      title: 'Nightly sync failed',
      metadata: { inboxRef: 'ask:err-1' },
    });
    await settle();

    expect(frames.map((f) => f.type)).toContain('notification.new');
    expect(inboxFrames(frames)).toEqual([{ type: 'inbox.changed', projectId: 'p1' }]);
    ws.close();
  });

  it('an FYI with no inbox item reaches the notification list but not the inbox', async () => {
    const userId = `inbox-signal-${crypto.randomUUID()}`;
    const notification = stub(userId);
    const { ws, frames } = await connect(notification);

    await notification.createNotification(userId, {
      projectId: 'p1',
      type: 'task_complete',
      urgency: 'low',
      title: 'Done',
    });
    await settle();

    // Liveness: the socket received the notification itself.
    expect(frames.map((f) => f.type)).toContain('notification.new');
    expect(inboxFrames(frames)).toEqual([]);
    ws.close();
  });

  it('signals the inbox even when in-app notifications for the type are turned off', async () => {
    const userId = `inbox-signal-${crypto.randomUUID()}`;
    const notification = stub(userId);
    await notification.updatePreference(userId, 'needs_input', 'in_app', false);
    await notification.updatePreference(userId, 'needs_input', 'web_push', false);
    const { ws, frames } = await connect(notification);

    await notification.createNotification(userId, {
      projectId: 'p2',
      type: 'needs_input',
      urgency: 'high',
      title: 'Which region?',
    });
    await settle();

    expect(frames.map((f) => f.type)).not.toContain('notification.new');
    expect(inboxFrames(frames)).toEqual([{ type: 'inbox.changed', projectId: 'p2' }]);
    ws.close();
  });

  it('the service helper signals each person once', async () => {
    const userId = `inbox-signal-${crypto.randomUUID()}`;
    const { ws, frames } = await connect(stub(userId));

    await signalInboxChanged(env.NOTIFICATION, [userId, userId], 'p3');
    await settle();

    expect(frames).toEqual([{ type: 'inbox.changed', projectId: 'p3' }]);
    ws.close();
  });

  it('the runtime answers the keepalive ping with the pong frame', async () => {
    const userId = `inbox-signal-${crypto.randomUUID()}`;
    const notification = stub(userId);
    const { ws, raw } = await connect(notification);

    const pair = await runInDurableObject(notification, (_instance, state) =>
      state.getWebSocketAutoResponse()
    );
    expect(pair?.request).toBe(NOTIFICATION_WS_PING);
    expect(pair?.response).toBe(NOTIFICATION_WS_PONG);

    ws.send(NOTIFICATION_WS_PING);
    await settle();
    expect(raw).toEqual([NOTIFICATION_WS_PONG]);
    // The runtime answered it (the auto-response is stamped), not the DO's message handler.
    const answeredAt = await runInDurableObject(notification, (_instance, state) => {
      const [server] = state.getWebSockets();
      return server ? state.getWebSocketAutoResponseTimestamp(server) : null;
    });
    expect(answeredAt).toBeInstanceOf(Date);
    ws.close();
  });
});
