/**
 * The files of sleeping chats that a person's own machine still has.
 *
 * The machine names them with every token request (`packages/vm-agent/internal/machine/keeping.go`)
 * and deletes only by this answer, so a machine that was off for weeks starts with SAM's word.
 */
import * as v from 'valibot';

import type { Env } from '../env';
import { machineSetting } from './machine-enrollment';
import { resolvePlacementAdmissionPolicy } from './node-lifetime-admission';

/** Machines of an earlier release send no list and get no rules. */
export const KeptFilesSchema = v.object({
  kept: v.optional(
    v.pipe(
      v.array(v.object({ workspaceId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)) })),
      v.maxLength(500)
    )
  ),
});
export type KeptFilesReport = v.InferOutput<typeof KeptFilesSchema>;

export interface KeptFilesRules {
  /** Workspaces no chat can continue: it ended, its time was up, or it slept elsewhere since. */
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
  const [days, policy, wanted] = await Promise.all([
    machineSetting(env, 'machines.keepFilesDays'),
    resolvePlacementAdmissionPolicy(env),
    kept.length ? stillWanted(env, nodeId, kept) : new Set<string>(),
  ]);
  return {
    forget: kept.filter((id) => !wanted.has(id)),
    days,
    diskPercent: policy.diskPressureThresholdPercent,
  };
}

/**
 * A chat's snapshot row names the workspace it last slept in. It goes when the chat ends
 * (`deleteSessionSnapshotState`) or can no longer wake (`session-snapshot-purge.ts`).
 */
async function stillWanted(env: Env, nodeId: string, kept: string[]): Promise<Set<string>> {
  const { results } = await env.DATABASE.prepare(
    `SELECT workspace_id AS id FROM session_snapshots
      WHERE node_id = ? AND workspace_id IN (SELECT value FROM json_each(?))`
  )
    .bind(nodeId, JSON.stringify(kept))
    .all<{ id: string }>();
  return new Set(results.map((row) => row.id));
}
