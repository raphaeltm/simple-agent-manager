import { runInDurableObject } from 'cloudflare:test';
import { Hono } from 'hono';

import { VmAgentContainer } from '../../../src/durable-objects/vm-agent-container';
import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import { workspaceSubdomainProxy } from '../../../src/routes/workspace-subdomain-proxy';
import { signPortAccessToken } from '../../../src/services/jwt';
import type { VmAgentContainerTestDouble } from './vm-agent-container-double';

/**
 * Run the authenticated production proxy and all DO admission/recovery methods.
 * Workers has no Container service: only startRuntime (physical compute launch)
 * and the SDK transport/scheduler shell are substituted. The launch probe throws
 * immediately rather than pretending that a restore succeeded; any invocation is
 * a regression. D1, JWT verification and DO storage remain real.
 */
export async function probeStartupSleepPortProxy(
  bindings: Env,
  fixture: {
    runtime: DurableObjectStub<VmAgentContainerTestDouble>;
    node: string;
    workspace: string;
    project: string;
    chat: string;
    user: string;
  }
): Promise<{ status: number; body: string; launches: number }> {
  const cookie = await signPortAccessToken(fixture.user, fixture.workspace, 3000, bindings);
  return runInDurableObject(fixture.runtime, async (instance) => {
    let launches = 0;
    // Object.create avoids the Container constructor, which requires an absent
    // Workers test container service. Every lifecycle/recovery method is real.
    const runtime = Object.assign(Object.create(VmAgentContainer.prototype), {
      env: bindings,
      ctx: instance.ctx,
      lifecycleChain: Promise.resolve(),
      wakeChain: Promise.resolve(),
      clearKeepaliveSchedule: async () => {},
      stop: async () => {},
      startRuntime: async () => {
        launches++;
        throw new Error('Test physical launch boundary reached during sleep finalization');
      },
    }) as VmAgentContainer;
    await instance.ctx.storage.put('launchConfig', {
      nodeId: fixture.node,
      workspaceId: fixture.workspace,
      projectId: fixture.project,
      chatSessionId: fixture.chat,
      repository: '',
      branch: 'main',
      workspaceDir: '/workspace',
      controlPlaneUrl: `https://api.${bindings.BASE_DOMAIN}`,
      vmAgentPort: 8080,
    });
    const proxyBindings = {
      ...bindings,
      VM_AGENT_CONTAINER: {
        idFromName: bindings.VM_AGENT_CONTAINER!.idFromName.bind(bindings.VM_AGENT_CONTAINER),
        get: () => runtime,
      },
    } as unknown as Env;
    const app = new Hono<{ Bindings: Env }>();
    app.onError(handleAppError);
    app.use('*', workspaceSubdomainProxy);
    const response = await app.request(
      `https://ws-${fixture.workspace.toLowerCase()}--3000.${bindings.BASE_DOMAIN}/`,
      { headers: { Cookie: `sam_port_access=${cookie}` } },
      proxyBindings
    );
    return { status: response.status, body: await response.text(), launches };
  });
}
