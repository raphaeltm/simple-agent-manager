// The policy rules live in @simple-agent-manager/repo-hosting (worker modularization W7) and are
// re-exported so the worker's importers are unchanged. Which profile applies is decided here,
// with the same predicate as every other use of a run's profile.
import { gitHubTokenOptionsForStoredPolicy } from '@simple-agent-manager/repo-hosting';
import { and, eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import { profileValidForRunCondition } from './workspace-runtime-assets';

export {
  GitHubCliPolicyError,
  parseGitHubCliPolicyJson,
  readOnlyGitHubPermissions,
} from '@simple-agent-manager/repo-hosting';

/**
 * Token limits set by the profile a run uses, or null when that profile sets none. The caller
 * names the profile: the credential helper passes the workspace's profile hint, a job passes its
 * running session's. A project profile applies to every member who runs it, whoever created it;
 * a global profile applies only to its owner.
 */
export async function resolveProfileGitHubTokenOptions(
  db: ReturnType<typeof drizzle<typeof schema>>,
  input: {
    profileId: string | null;
    projectId: string | null;
    userId: string;
    githubRepoId: number | null;
  }
): Promise<ReturnType<typeof gitHubTokenOptionsForStoredPolicy>> {
  if (!input.profileId || !input.projectId) return null;
  const [profile] = await db
    .select({ githubCliPolicy: schema.agentProfiles.githubCliPolicy })
    .from(schema.agentProfiles)
    .where(
      and(
        eq(schema.agentProfiles.id, input.profileId),
        profileValidForRunCondition(input.projectId, input.userId)
      )
    )
    .limit(1);
  return gitHubTokenOptionsForStoredPolicy(profile?.githubCliPolicy ?? null, input.githubRepoId);
}
