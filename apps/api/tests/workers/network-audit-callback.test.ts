import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { expect, it } from 'vitest';

import type { Env } from '../../src/env';
import worker from '../../src/index';
import { signCallbackToken, signNodeCallbackToken } from '../../src/services/jwt';
import { getNetworkAudit } from '../../src/services/network-audit';
import {
  seedInstallation,
  seedNode,
  seedProject,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';

it('accepts a final network report during stop and fences both credentials at retirement through the real Worker', async () => {
  const testEnv = env as unknown as Env;
  const projectId = 'network-project',
    workspaceId = 'network-workspace',
    nodeId = 'network-node',
    user = 'network-owner';
  await seedUser(user);
  await seedInstallation('network-install', user);
  await seedProject(projectId, user, 'network-install');
  await seedNode(nodeId, user, { status: 'running' });
  await seedWorkspace(workspaceId, nodeId, user, { status: 'running', projectId });
  const token = await signCallbackToken(workspaceId, testEnv, { callbackGeneration: null });
  const nodeToken = await signNodeCallbackToken(nodeId, testEnv, { callbackGeneration: null });
  let sequence = 0;
  const upload = async (credential: string) => {
    const now = Date.now();
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(
        `https://api.${env.BASE_DOMAIN}/api/projects/${projectId}/workspace-network-audit`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            workspaceId,
            nodeId,
            chunkSequence: ++sequence,
            startedAt: now - 50,
            endedAt: now,
            networkAudit: {
              truncated: false,
              rows: [
                {
                  host: 'example.test',
                  port: 443,
                  connections: 1,
                  sentBytes: 2,
                  receivedBytes: 3,
                  firstSeen: now,
                  lastSeen: now,
                },
              ],
            },
          }),
        }
      ),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    return response.status;
  };
  const setWorkspace = (status: string) =>
    env.DATABASE.prepare('UPDATE workspaces SET status=? WHERE id=?')
      .bind(status, workspaceId)
      .run();
  expect(await upload('invalid')).toBe(401);
  expect(await upload(token)).toBe(200);
  await setWorkspace('stopping');
  expect(await upload(nodeToken)).toBe(200);
  for (const status of ['stopped', 'deleted', 'error', 'sleeping']) {
    await setWorkspace(status);
    expect(await upload(token), status).toBe(410);
    expect(await upload(nodeToken), status).toBe(410);
  }
  await setWorkspace('running');
  for (const status of ['stopping', 'stopped', 'destroying', 'destroyed', 'deleting', 'deleted']) {
    await env.DATABASE.prepare('UPDATE nodes SET status=? WHERE id=?').bind(status, nodeId).run();
    expect(await upload(token), status).toBe(410);
  }
  expect((await getNetworkAudit(testEnv, projectId)).rows).toMatchObject([
    { host: 'example.test', connections: 2 },
  ]);
});
