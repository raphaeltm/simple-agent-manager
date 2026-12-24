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

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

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
    await settle();
    expect(ownerSocket.frames).toEqual([]);

    await sync();
    await settle();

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
    await settle();
    expect(ownerSocket.frames).toHaveLength(1);

    ownerSocket.ws.close();
    otherSocket.ws.close();
  });
});
