import { configureRepoHostingPort } from '@simple-agent-manager/repo-hosting/ports';
import { Hono } from 'hono';

import { handleAppError } from '../../../src/middleware/app-error-handler';
import { repoBrowseRoutes } from '../../../src/routes/projects/repo-browse';

configureRepoHostingPort('artifacts', { resolve: (env) => env.ARTIFACTS ?? null });
const app = new Hono();
app.onError(handleAppError);
app.route('/', repoBrowseRoutes);

export default {
  fetch(request: Request, env: Record<string, unknown>) {
    // Only the external repository capability is substituted. Git smart HTTP is served
    // by the real git-http-backend outside workerd; no Git client/provider calls are mocked.
    env.ARTIFACTS = {
      get: async () => ({
        remote: 'https://fixture.git/repo.git',
        createToken: async () => ({ plaintext: 'fixture-only-token' }),
      }),
    };
    return app.fetch(request, env);
  },
};
