import * as v from 'valibot';

import type { Env } from '../env';
import { errors } from '../middleware/error';
import { resolveInstallationId } from './node-provider-labels';

/** An operator writes this exact, short-lived authorization to staging KV only. */
export const DisposableRebootPlanSchema = v.strictObject({
  nodeId: v.string(),
  userId: v.string(),
  workspaceId: v.string(),
  incarnation: v.string(),
  instanceId: v.pipe(v.string(), v.regex(/^[0-9]{1,20}$/)),
  providerScope: v.string(),
  location: v.string(),
  installationId: v.string(),
  environment: v.string(),
  expiresAt: v.pipe(v.number(), v.integer()),
  deadlineSeconds: v.pipe(v.number(), v.integer(), v.minValue(30), v.maxValue(900)),
  disposable: v.literal(true),
});
export type DisposableRebootPlan = v.InferOutput<typeof DisposableRebootPlanSchema>;
export const disposableRebootPlanKey = (nodeId: string) => `disposable-node-reboot-test:${nodeId}`;

export function requireRebootTestEnvironment(env: Env): void {
  // Exact allowlist, not a !production predicate: missing or custom environments fail closed.
  if (!['staging', 'staging2'].includes(env.ENVIRONMENT ?? ''))
    throw errors.notFound('Reboot test');
}

export async function readDisposableRebootPlan(
  env: Env,
  nodeId: string,
  userId: string,
  requireFresh = true
): Promise<DisposableRebootPlan> {
  requireRebootTestEnvironment(env);
  const raw = await env.KV.get(disposableRebootPlanKey(nodeId), 'json');
  const parsed = v.safeParse(DisposableRebootPlanSchema, raw);
  if (!parsed.success)
    throw errors.forbidden('Exact disposable staging reboot authorization is missing or malformed');
  const plan = parsed.output;
  if (
    plan.nodeId !== nodeId ||
    plan.userId !== userId ||
    plan.environment !== env.ENVIRONMENT ||
    plan.installationId !== resolveInstallationId(env) ||
    (requireFresh && plan.expiresAt <= Date.now())
  ) {
    throw errors.forbidden(
      'Disposable staging reboot authorization is expired or has a different owner or installation'
    );
  }
  return plan;
}
