/** Revalidate only a dispatch's explicit account; ordinary and secondary-agent selection is unchanged. */
import { and, desc, eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { AppError, errors } from '../../middleware/error';
import { validateRunAgentConfiguration } from '../../services/run-agent-configuration';
import { readTaskRunSettings } from '../../services/task-run-settings';
import { assertWorkspaceCallbackIdentityCurrent } from './_helpers';

export async function assertNamedDispatchAccountUsable(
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
    await validateRunAgentConfiguration(db, {
      userId: workspace.userId,
      projectId: workspace.projectId,
      configurationId: input.configurationId,
      agentType: input.agentType,
      encryptionKey: input.encryptionKey,
    });
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const message = `The named account is no longer usable for ${input.agentType}. Choose another account and retry. ${error.message}`;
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
