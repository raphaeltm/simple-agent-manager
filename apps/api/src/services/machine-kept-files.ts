/**
 * What a person's own machine still has of their chats: files of sleeping ones, and workspaces.
 *
 * The machine names both with every token request (`packages/vm-agent/internal/machine/keeping.go`)
 * and deletes only by this answer, so a machine that was off for weeks starts with SAM's word.
 */
import * as v from 'valibot';

import type { Env } from '../env';
import { machineSetting } from './machine-enrollment';
import { resolvePlacementAdmissionPolicy } from './node-lifetime-admission';

const REPORT_LIMIT = 500;
const WorkspaceIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(64));

/** Machines of an earlier release send no list and get no rules. */
export const KeptFilesSchema = v.object({
  kept: v.optional(
    v.pipe(v.array(v.object({ workspaceId: WorkspaceIdSchema })), v.maxLength(REPORT_LIMIT))
  ),
  running: v.optional(v.pipe(v.array(WorkspaceIdSchema), v.maxLength(REPORT_LIMIT)), []),
});
export type KeptFilesReport = v.InferOutput<typeof KeptFilesSchema>;

export interface KeptFilesRules {
  /**
   * Kept files no chat can continue with, because it ended, its time was up, or it slept elsewhere
   * since. And workspaces SAM ended, or stopped that long ago, whose deletion never got through.
   */
  forget: string[];
  days: number;
  /** The same limit at which this machine gets no new chats, so making room comes first. */
  diskPercent: number;
}

export async function keptFilesRules(
  env: Env,
  nodeId: string,
  report: KeptFilesReport
): Promise<KeptFilesRules | null> {
  if (!report.kept) return null;
  const kept = report.kept.map((entry) => entry.workspaceId);
  const [days, policy] = await Promise.all([
    machineSetting(env, 'machines.keepFilesDays'),
    resolvePlacementAdmissionPolicy(env),
  ]);
  const wanted = await stillWanted(env, nodeId, kept, report.running, days);
  return {
    forget: [...kept, ...report.running].filter((id) => !wanted.has(id)),
    days,
    diskPercent: policy.diskPressureThresholdPercent,
  };
}

/**
 * A chat's snapshot row names the workspace it last slept in. It goes when the chat ends
 * (`deleteSessionSnapshotState`) or can no longer wake (`session-snapshot-purge.ts`).
 */
async function stillWanted(
  env: Env,
  nodeId: string,
  kept: string[],
  running: string[],
  days: number
): Promise<Set<string>> {
  if (!kept.length && !running.length) return new Set();
  const { results } = await env.DATABASE.prepare(
    `SELECT workspace_id AS id FROM session_snapshots
      WHERE node_id = ?1 AND workspace_id IN (SELECT value FROM json_each(?2))
     UNION ALL
     SELECT id FROM workspaces
      WHERE node_id = ?1 AND id IN (SELECT value FROM json_each(?3)) AND status != 'deleted'
        AND (status IN ('pending', 'creating', 'running', 'recovery')
          OR julianday(updated_at) >= julianday('now', ?4))`
  )
    .bind(nodeId, JSON.stringify(kept), JSON.stringify(running), `-${days} days`)
    .all<{ id: string }>();
  return new Set(results.map((row) => row.id));
}
