/**
 * Test-only Worker for `tests/workers/sam-tools-loopback-workerd.test.ts`: runs the production
 * SAM tools forwarder in a real Durable Object, with the runtime's own `ctx.exports` and storage.
 * The real `VmAgentContainer` cannot be built without a container, so this object holds only the
 * forwarder. The default handler stands in for the API and reports what reached it.
 */
import { DurableObject } from 'cloudflare:workers';

import {
  handleSamToolsOutboundForContainer,
  recordSamToolsAuth,
  samToolsLoopbackFrom,
} from '../../../src/durable-objects/vm-agent-container-sam-tools-forward';
import { isMissingSamToolsRecordMethod } from '../../../src/services/sam-tools-internal-address';

interface TestEnv {
  FORWARDER: DurableObjectNamespace<SamToolsForwarder>;
}

export class SamToolsForwarder extends DurableObject<TestEnv> {
  async record(agentSessionId: string, token: string): Promise<void> {
    await recordSamToolsAuth(this.ctx.storage, agentSessionId, token);
  }

  async fails(): Promise<void> {
    throw new Error('object unavailable');
  }

  async outbound(request: Request): Promise<Response> {
    const result = await handleSamToolsOutboundForContainer(
      request,
      this.ctx.storage,
      'example.test',
      samToolsLoopbackFrom(this.ctx.exports)
    );
    const headers = new Headers(result.response.headers);
    headers.set('x-test-outcome', result.outcome);
    return new Response(result.response.body, { status: result.response.status, headers });
  }
}

export default {
  async fetch(request: Request, env: TestEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === 'api.example.test') {
      return Response.json({
        url: request.url,
        method: request.method,
        headers: Object.fromEntries(request.headers),
        body: await request.text(),
      });
    }
    const container = env.FORWARDER.getByName(url.searchParams.get('container') ?? 'none');
    if (url.pathname === '/record') {
      const { session, token } = await request.json<{ session: string; token: string }>();
      await container.record(session, token);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/older') {
      // This class has no `holdsSamToolsAuth`, like an object from before the internal address.
      const older = container as unknown as Record<
        'holdsSamToolsAuth' | 'fails',
        () => Promise<unknown>
      >;
      const recognised = (call: Promise<unknown>) =>
        call.then(() => 'answered', isMissingSamToolsRecordMethod);
      return Response.json({
        missing: await recognised(older.holdsSamToolsAuth()),
        otherFailure: await recognised(older.fails()),
      });
    }
    // The address the container called, as Cloudflare's interception would hand it over.
    const intercepted = new Request(`http://sam-tools.internal${url.pathname}`, request);
    return container.outbound(intercepted);
  },
};
