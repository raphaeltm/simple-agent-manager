// Entry module of the owner-account installation service. scripts/build-service.mjs
// bundles it into the single `worker.js` module that provision.ts uploads; the
// export names are the Durable Object class names provision.ts binds.
import type { ServiceEnv } from './types';
import { SERVICE_BUNDLE_VERSION } from './version';

export { InstallationBuilder } from './builder';
export { MaintenanceCoordinator } from './coordinator';

export default {
  async fetch(request: Request, env: ServiceEnv): Promise<Response> {
    const stub = env.MAINTENANCE.get(env.MAINTENANCE.idFromName('owner'));
    const response = await stub.fetch(request);
    if (new URL(request.url).pathname !== '/health') return response;
    // /health's body reports the coordinator Durable Object's code; this header reports
    // the code of the Worker that received the request. They differ while an update rolls out.
    const headers = new Headers(response.headers);
    headers.set('X-SAM-Service-Worker-Version', SERVICE_BUNDLE_VERSION);
    return new Response(response.body, { status: response.status, headers });
  },
};
