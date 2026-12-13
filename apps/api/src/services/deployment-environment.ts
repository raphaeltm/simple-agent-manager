import { and, eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import { errors } from '../middleware/error';

export type DeploymentDb = ReturnType<typeof drizzle<typeof schema>>;

/** Call after authorizing access to the project. */
export async function requireDeploymentEnvironment(
  db: DeploymentDb,
  projectId: string,
  envId: string
): Promise<schema.DeploymentEnvironmentRow> {
  const [environment] = await db
    .select()
    .from(schema.deploymentEnvironments)
    .where(
      and(
        eq(schema.deploymentEnvironments.id, envId),
        eq(schema.deploymentEnvironments.projectId, projectId)
      )
    )
    .limit(1);

  if (!environment) {
    throw errors.notFound('Deployment environment');
  }
  return environment;
}
