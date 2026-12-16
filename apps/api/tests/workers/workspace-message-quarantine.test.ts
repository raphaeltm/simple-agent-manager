import { env, SELF } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  seedInstallation,
  seedNode,
  seedProject,
  seedSignedInUser,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';

const suffix = crypto.randomUUID();
const owner = `quarantine-owner-${suffix}`;
const foreign = `quarantine-foreign-${suffix}`;
const projectId = `quarantine-project-${suffix}`;
const nodeId = `quarantine-node-${suffix}`;
const workspaceId = `quarantine-workspace-${suffix}`;
const path = `https://api.test.example.com/api/workspaces/${workspaceId}/message-quarantine`;
let ownerCookie = '';
let foreignCookie = '';

beforeAll(async () => {
  await seedUser(owner);
  await seedUser(foreign);
  await seedInstallation(`quarantine-install-${suffix}`, owner);
  await seedProject(projectId, owner, `quarantine-install-${suffix}`);
  await seedNode(nodeId, owner);
  await seedWorkspace(workspaceId, nodeId, owner, {
    projectId,
    status: 'deleted',
    chatSessionId: 'original-chat',
  });
  ownerCookie = await seedSignedInUser(owner);
  foreignCookie = await seedSignedInUser(foreign);
});

afterEach(() => vi.unstubAllGlobals());

function stubExport() {
  const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    expect(url.pathname).toBe(`/workspaces/${workspaceId}/message-quarantine`);
    expect(new Headers(init?.headers).get('Authorization')).toMatch(/^Bearer /);
    expect(new Headers(init?.headers).get('X-SAM-Workspace-Id')).toBe(workspaceId);
    const sequence = Number(url.searchParams.get('after')) + 1;
    return Response.json({
      messages: [
        {
          messageId: `original-${sequence}`,
          sessionId: 'original-chat',
          content: 'original',
          sequence,
          quarantinedAt: '2026-12-15T00:00:00Z',
          reason: 'session_switch',
          successorSessionId: 'next-chat',
        },
      ],
      nextAfter: sequence,
      hasMore: sequence < 2,
    });
  });
  vi.stubGlobal('fetch', upstream);
  return upstream;
}

describe('owner message quarantine export through the complete Worker', () => {
  it('exports originals after workspace deletion and follows the original sequence cursor', async () => {
    const upstream = stubExport();
    const first = await SELF.fetch(`${path}?after=0`, { headers: { Cookie: ownerCookie } });
    expect(first.status).toBe(200);
    const page = await first.json<{
      messages: { messageId: string; sessionId: string }[];
      nextAfter: number;
      hasMore: boolean;
    }>();
    expect(page.messages[0]).toMatchObject({ messageId: 'original-1', sessionId: 'original-chat' });
    expect(page.hasMore).toBe(true);
    const second = await SELF.fetch(`${path}?after=${page.nextAfter}`, {
      headers: { Cookie: ownerCookie },
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      nextAfter: 2,
      hasMore: false,
      messages: [{ messageId: 'original-2' }],
    });
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(
      (
        await env.DATABASE.prepare('SELECT status FROM workspaces WHERE id = ?')
          .bind(workspaceId)
          .first<{ status: string }>()
      )?.status
    ).toBe('deleted');
  });

  it('refuses unauthenticated and foreign owners before contacting the VM', async () => {
    const upstream = stubExport();
    expect((await SELF.fetch(path)).status).toBe(401);
    expect((await SELF.fetch(path, { headers: { Cookie: foreignCookie } })).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
    expect((await SELF.fetch(path, { headers: { Cookie: ownerCookie } })).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it.each(['-1', 'invalid', '1.5', '9007199254740992'])(
    'refuses invalid cursor %s before contacting the VM',
    async (after) => {
      const upstream = stubExport();
      expect(
        (await SELF.fetch(`${path}?after=${after}`, { headers: { Cookie: ownerCookie } })).status
      ).toBe(400);
      expect(upstream).not.toHaveBeenCalled();
    }
  );
});
