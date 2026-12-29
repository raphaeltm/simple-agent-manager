/**
 * Registers the Instant SAM tools outbound-HTTP interception handler on `VmAgentContainer`.
 *
 * `index.ts` exports the class FROM THIS MODULE, so the class cannot reach the runtime without the
 * handler: the static `outboundByHost` assignment must run before the first `VmAgentContainer` is
 * constructed, so the Container SDK sets `usingInterception` on construct and intercepts
 * `sam-tools.internal` from boot
 * (@cloudflare/containers 0.3.7 `dist/lib/container.js:362` reads `ctor.outboundByHost`).
 *
 * It is NOT imported by `vm-agent-container.ts` (which imports only the pure
 * `vm-agent-container-sam-tools-forward.ts`), so there is no import cycle.
 */
import type { OutboundHandler } from '@cloudflare/containers';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { SAM_TOOLS_INTERNAL_HOST } from '../services/sam-tools-internal-address';
import { VmAgentContainer } from './vm-agent-container';

/**
 * Runs in the `ContainerProxy` WorkerEntrypoint (outside the container), invoked with
 * `ctx.containerId === this.ctx.id.toString()` of the originating container DO (verified
 * against @cloudflare/containers 0.3.7 `dist/lib/container.js:1187`). `idFromString`
 * therefore reconstructs the exact instance whose container made the request; the DO then
 * validates the address against the session it owns and attaches the token.
 *
 * Kept static and never runtime-mutated so interception stays in the cheap per-host mode,
 * which works at our compatibility date (`interceptHttps` default false).
 */
async function samToolsOutboundHandler(
  request: Request,
  env: Env,
  ctx: { containerId: string }
): Promise<Response> {
  const namespace = env.VM_AGENT_CONTAINER;
  if (!namespace) {
    // Binding absent — fail closed, non-disclosing (identical to an unknown session).
    return new Response('Not found', { status: 404 });
  }
  try {
    const stub = namespace.get(namespace.idFromString(ctx.containerId));
    return await stub.handleSamToolsOutbound(request);
  } catch (error) {
    // The object was reset, replaced or overloaded. Not repeated: it may already have forwarded.
    log.error('sam_tools.outbound_object_failed', {
      containerId: ctx.containerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return new Response('SAM tools are unavailable', { status: 503 });
  }
}

// Bounded cast at the library registration boundary (rule 51): the library's `OutboundHandler`
// is generic over `Cloudflare.Env`, and letting TypeScript compare it structurally against our
// `Env` (which references `DurableObjectNamespace<VmAgentContainer>`, which references `Env`)
// triggers an infinitely-deep instantiation. The handler only reads `ctx.containerId`.
VmAgentContainer.outboundByHost = {
  [SAM_TOOLS_INTERNAL_HOST]: samToolsOutboundHandler as unknown as OutboundHandler,
};

export { VmAgentContainer };
