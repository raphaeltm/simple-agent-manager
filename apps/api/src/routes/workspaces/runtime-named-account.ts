/** Revalidate only a dispatch's explicit account; ordinary and secondary-agent selection is unchanged. */
import { and, desc, eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { AppError, errors } from '../../middleware/error';
import { resolveRunAgentConfiguration } from '../../services/run-agent-configuration';
import { readTaskRunSettings } from '../../services/task-run-settings';
import { assertWorkspaceCallbackIdentityCurrent } from './_helpers';

export async function resolveNamedDispatchAgentKey(
  env: Env,
  db: ReturnType<typeof drizzle<typeof schema>>,
  workspace: Parameters<typeof assertWorkspaceCallbackIdentityCurrent>[1],
  input: { configurationId: string | null | undefined; agentType: string; encryptionKey: string }
) {
  if (!input.configurationId || !workspace.projectId) return;
  const task = await db
    .select({ id: schema.tasks.id, settings: schema.tasks.agentRunSettingsJson })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.workspaceId, workspace.workspaceId),
        eq(schema.tasks.projectId, workspace.projectId),
        eq(schema.tasks.userId, workspace.userId),
        eq(schema.tasks.agentConfigurationId, input.configurationId)
      )
    )
    .orderBy(desc(schema.tasks.createdAt), desc(schema.tasks.id))
    .limit(1)
    .get();
  // Pre-prototype browser runs carry no dispatch settings. Keep their behavior.
  if (!task?.settings) return;
  try {
    const stored = readTaskRunSettings(task.settings);
    // The workspace can also host an intentionally different agent. Only the
    // dispatched agent's own choice is pinned; the existing skip stays intact.
    if (stored.agentType && stored.agentType !== input.agentType) return;
    const selected = await resolveRunAgentConfiguration(db, {
      userId: workspace.userId,
      projectId: workspace.projectId,
      configurationId: input.configurationId,
      agentType: input.agentType,
      encryptionKey: input.encryptionKey,
    });
    if (!selected.credential) throw errors.badRequest('The named account could not be resolved');
    // Carry the validated key and reference together. A second selection after
    // this await could see a changed binding and fall through to another account.
    return selected.credential;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const message = `The named account is no longer usable for ${input.agentType}. Choose another account and retry. ${error.message}`;
    log.warn('dispatch.named_account_boot_rejected', {
      taskId: task.id,
      projectId: workspace.projectId,
      userId: workspace.userId,
      workspaceId: workspace.workspaceId,
      agentType: input.agentType,
      reason: 'named_account_unusable',
      action: 'rejected',
    });
    await assertWorkspaceCallbackIdentityCurrent(env, workspace, 'agent_key');
    await db
      .update(schema.tasks)
      .set({ errorMessage: message })
      .where(
        and(
          eq(schema.tasks.id, task.id),
          eq(schema.tasks.projectId, workspace.projectId),
          eq(schema.tasks.userId, workspace.userId),
          eq(schema.tasks.workspaceId, workspace.workspaceId)
        )
      );
    throw errors.badRequest(message);
  }
}
