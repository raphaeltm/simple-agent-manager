/**
 * The engine's step for the staging-only fake AI upstream (`fake-ai-upstream.ts`): deployment
 * content of a staging installation, not a check.
 *
 * `sync-wrangler-config.ts` already gives a staging stack's API Worker the vars that route
 * allowlisted test calls to the fake (`fakeAiUpstreamWorkerVars`). This step creates the Worker and
 * its AI Gateway custom provider those vars name, from the same plan, so an engine build (through
 * an installation service or the shared CI engine) never leaves the API pointing at nothing.
 * `deploy-reusable.yml` runs the script itself only when it does not use the shared engine.
 */
import {
  credentialEnvironmentForStack,
  fakeAiUpstreamPlanOrNull,
} from './fake-ai-upstream-plan.js';

export interface FakeAiUpstreamStep {
  /** `pnpm` arguments; the script reads the remaining inputs from the engine environment. */
  args: string[];
  /** Inputs the engine environment does not already carry. */
  env: { CREDENTIAL_ENVIRONMENT: string; DEPLOY_STACK: string };
}

/** The step for `stack`, or null for every stack the plan refuses (production included). */
export function fakeAiUpstreamStep(stack: string, prefix: string): FakeAiUpstreamStep | null {
  const credentialEnvironment = credentialEnvironmentForStack(stack);
  if (!fakeAiUpstreamPlanOrNull({ credentialEnvironment, stack, prefix })) return null;
  return {
    args: ['exec', 'tsx', 'scripts/deploy/fake-ai-upstream.ts'],
    env: { CREDENTIAL_ENVIRONMENT: credentialEnvironment, DEPLOY_STACK: stack },
  };
}
