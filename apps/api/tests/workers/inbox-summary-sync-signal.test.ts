/**
 * An attention item reaches the inbox through the ProjectData summary sync (D1
 * `session_summaries.attention_json`). Once that write lands, the sync tells the chat owner's
 * open tabs through their NotificationService socket (`inbox.changed`), so an open inbox
 * refetches when the item is actually readable. Real Durable Objects on both sides: the
 * ProjectData sync calls the NotificationService RPC a real hibernatable socket listens on.
 */
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import type { NotificationService } from '../../src/durable-objects/notification';
import type { Env } from '../../src/env';
import * as projectDataService from '../../src/services/project-data';
import { seedInstallation, seedProject, seedUser } from './helpers/seed-d1';

const testEnv = env as unknown as Env;
type Frame = { type: string } & Record<string, unknown>;

async function connect(userId: string) {
  const notification = testEnv.NOTIFICATION.get(
    testEnv.NOTIFICATION.idFromName(userId)
  ) as DurableObjectStub<NotificationService>;
  const response = await notification.fetch('https://do/ws', { headers: { Upgrade: 'websocket' } });
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  ws.accept();
  const frames: Frame[] = [];
  ws.addEventListener('message', (event) => frames.push(JSON.parse(event.data as string) as Frame));
  return { ws, frames };
}

/** Bounded wait until the socket has received `count` frames. */
async function framesArrive(frames: Frame[], count: number) {
  for (let i = 0; i < 100 && frames.length < count; i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  expect(frames.length).toBeGreaterThanOrEqual(count);
}

/**
 * A completion barrier for absence checks: signal this user directly and wait for that frame.
 * An earlier signal from the sync was sent before it, so it would have arrived by then.
 */
async function barrier(userId: string, frames: Frame[]) {
  const before = frames.length;
  await (
    testEnv.NOTIFICATION.get(
      testEnv.NOTIFICATION.idFromName(userId)
    ) as unknown as DurableObjectStub<NotificationService>
  ).signalInboxChanged('barrier');
  await framesArrive(frames, before + 1);
  expect(frames.at(-1)).toEqual({ type: 'inbox.changed', projectId: 'barrier' });
  frames.pop();
}

type ProjectDataInternals = {
  runSummarySyncLocked(): Promise<void>;
  summarySync: { timer: ReturnType<typeof setTimeout> | null };
  createAttentionMarker(opts: {
    sessionId: string;
    taskId: string | null;
    workspaceId: string | null;
    kind: string;
    source: string;
    reason?: string | null;
  }): Promise<{ id: string }>;
};

describe('summary sync → inbox.changed', () => {
  it('tells the chat owner, and only them, once a new attention item is in D1', async () => {
    const suffix = crypto.randomUUID();
    const owner = `sync-signal-owner-${suffix}`;
    const other = `sync-signal-other-${suffix}`;
    const installationId = `sync-signal-installation-${suffix}`;
    const projectId = `sync-signal-project-${suffix}`;
    await seedUser(owner);
    await seedUser(other);
    await seedInstallation(installationId, owner);
    await seedProject(projectId, owner, installationId);
    const sessionId = await projectDataService.createSession(
      testEnv,
      projectId,
      null,
      'Needs a decision',
      null,
      owner
    );
    const project = testEnv.PROJECT_DATA.get(testEnv.PROJECT_DATA.idFromName(projectId));
    const sync = () =>
      runInDurableObject(project, async (instance) => {
        const internals = instance as unknown as ProjectDataInternals;
        // Run the sync the debounce timer would run, now, and drop the pending timer.
        if (internals.summarySync.timer !== null) clearTimeout(internals.summarySync.timer);
        internals.summarySync.timer = null;
        await internals.runSummarySyncLocked();
      });
    // The first sync backfills the index; later ones are deltas.
    await sync();

    const ownerSocket = await connect(owner);
    const otherSocket = await connect(other);
    await runInDurableObject(project, async (instance) => {
      await (instance as unknown as ProjectDataInternals).createAttentionMarker({
        sessionId,
        taskId: null,
        workspaceId: null,
        kind: 'needs_input',
        source: 'agent',
        reason: 'Which region?',
      });
    });
    // Nothing is signalled before the item is readable in D1.
    await barrier(owner, ownerSocket.frames);
    expect(ownerSocket.frames).toEqual([]);

    await sync();
    await framesArrive(ownerSocket.frames, 1);
    await barrier(other, otherSocket.frames);

    // The item is in the D1 index the inbox reads...
    const row = await testEnv.DATABASE.prepare(
      'SELECT attention_json FROM session_summaries WHERE id = ?'
    )
      .bind(sessionId)
      .first<{ attention_json: string | null }>();
    expect(row?.attention_json).toContain('needs_input');
    // ...and the owner's open tab was told, once; someone else's was not.
    expect(ownerSocket.frames).toEqual([{ type: 'inbox.changed', projectId }]);
    expect(otherSocket.frames).toEqual([]);

    // A sync with nothing new about attention tells no one.
    await sync();
    await barrier(owner, ownerSocket.frames);
    expect(ownerSocket.frames).toHaveLength(1);

    ownerSocket.ws.close();
    otherSocket.ws.close();
  });

  it('tells the owner when a project’s first sync makes an existing item readable', async () => {
    // The first attention item of a project arrives before any sync: that sync is a backfill.
    const suffix = crypto.randomUUID();
    const owner = `sync-first-owner-${suffix}`;
    const installationId = `sync-first-installation-${suffix}`;
    const projectId = `sync-first-project-${suffix}`;
    await seedUser(owner);
    await seedInstallation(installationId, owner);
    await seedProject(projectId, owner, installationId);
    const sessionId = await projectDataService.createSession(
      testEnv,
      projectId,
      null,
      'First question',
      null,
      owner
    );
    const project = testEnv.PROJECT_DATA.get(testEnv.PROJECT_DATA.idFromName(projectId));
    const ownerSocket = await connect(owner);
    await runInDurableObject(project, async (instance) => {
      const internals = instance as unknown as ProjectDataInternals;
      await internals.createAttentionMarker({
        sessionId,
        taskId: null,
        workspaceId: null,
        kind: 'needs_input',
        source: 'agent',
        reason: 'Which region?',
      });
      if (internals.summarySync.timer !== null) clearTimeout(internals.summarySync.timer);
      internals.summarySync.timer = null;
      await internals.runSummarySyncLocked();
    });
    await framesArrive(ownerSocket.frames, 1);
    expect(ownerSocket.frames).toEqual([{ type: 'inbox.changed', projectId }]);
    ownerSocket.ws.close();
  });
});
