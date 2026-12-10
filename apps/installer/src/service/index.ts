// Entry module of the owner-account installation service. scripts/build-service.mjs
// bundles it into the single `worker.js` module that provision.ts uploads; the
// export names are the Durable Object class names provision.ts binds.
import type { ServiceEnv } from './types';

export { InstallationBuilder } from './builder';
export { MaintenanceCoordinator } from './coordinator';

export default {
  async fetch(request: Request, env: ServiceEnv): Promise<Response> {
    const stub = env.MAINTENANCE.get(env.MAINTENANCE.idFromName('owner'));
    return stub.fetch(request);
  },
};
