import * as v from 'valibot';

import type { Env } from '../env';
import { errors } from '../middleware/error';
import type { DisposableRebootPlan } from './disposable-node-reboot-plan';

const RecordSchema = v.object({
  node_id: v.string(),
  user_id: v.string(),
  workspace_id: v.string(),
  incarnation: v.string(),
  instance_id: v.string(),
  provider_scope: v.string(),
  request_id: v.string(),
  requested_at: v.string(),
  deadline_at: v.string(),
  before_uptime: v.number(),
  ticket: v.nullable(v.string()),
  dispatch_error: v.nullable(v.string()),
  dispatch_state: v.picklist(['unknown', 'accepted']),
});
export type DisposableRebootRecord = v.InferOutput<typeof RecordSchema>;

export async function readRebootRecord(
  env: Env,
  nodeId: string
): Promise<DisposableRebootRecord | null> {
  const raw = await env.DATABASE.prepare(
    'SELECT * FROM disposable_node_reboot_tests WHERE node_id = ?'
  )
    .bind(nodeId)
    .first();
  if (!raw) return null;
  const result = v.safeParse(RecordSchema, raw);
  if (!result.success)
    throw errors.conflict(
      'Reboot test record is malformed; inspect this disposable node without resending'
    );
  return result.output;
}

/** One D1 statement competes with final workspace admission. Its PK fences duplicate callers. */
export async function claimRebootTest(env: Env, plan: DisposableRebootPlan, uptime: number) {
  const now = new Date();
  const result = await env.DATABASE.prepare(
    `INSERT INTO disposable_node_reboot_tests
    (node_id,user_id,workspace_id,incarnation,instance_id,provider_scope,request_id,requested_at,deadline_at,before_uptime,dispatch_state)
    SELECT n.id,n.user_id,?,n.runtime_incarnation_id,n.provider_instance_id,?,?,?,?,?,'unknown'
    FROM nodes n WHERE n.id = ? AND n.user_id = ? AND n.runtime = 'vm' AND n.node_class = 'managed'
      AND n.node_role = 'workspace' AND n.status = 'running' AND n.cloud_provider = 'gcp'
      AND n.provider_instance_id = ? AND n.runtime_incarnation_id = ? AND n.vm_location = ?
      AND n.runtime_termination_confirmed_at IS NULL AND n.provider_deletion_requested_at IS NULL
      AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ? AND w.node_id = n.id AND w.user_id = n.user_id
        AND w.status = 'running' AND json_valid(w.resolved_reservation_json)
        AND json_type(w.resolved_reservation_json,'$.exclusiveNode') = 'true')
      AND NOT EXISTS (SELECT 1 FROM workspaces other WHERE other.node_id = n.id AND other.id != ? AND other.status != 'deleted')
    ON CONFLICT(node_id) DO NOTHING`
  )
    .bind(
      plan.workspaceId,
      plan.providerScope,
      crypto.randomUUID(),
      now.toISOString(),
      new Date(now.getTime() + plan.deadlineSeconds * 1000).toISOString(),
      uptime,
      plan.nodeId,
      plan.userId,
      plan.instanceId,
      plan.incarnation,
      plan.location,
      plan.workspaceId,
      plan.workspaceId
    )
    .run();
  return result.meta.changes === 1;
}
