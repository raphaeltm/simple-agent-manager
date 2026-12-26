import type { ProjectRuntimeConfigResponse } from '@simple-agent-manager/shared';
import { and, eq, sql } from 'drizzle-orm';
import { type drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import {
  collectedProvenanceColumns,
  isoOrNull,
  toCollectedProvenance,
} from '../../services/runtime-secret-request-records';

export async function buildProjectRuntimeConfigResponse(
  db: ReturnType<typeof drizzle<typeof schema>>,
  project: Pick<schema.Project, 'id'>
): Promise<ProjectRuntimeConfigResponse> {
  const [envRows, fileRows] = await Promise.all([
    db
      .select({
        envKey: schema.projectRuntimeEnvVars.envKey,
        storedValue: sql<
          string | null
        >`CASE WHEN ${schema.projectRuntimeEnvVars.isSecret} OR ${schema.projectRuntimeEnvVars.secretRequestId} IS NOT NULL THEN NULL ELSE ${schema.projectRuntimeEnvVars.storedValue} END`,
        isSecret:
          sql<boolean>`(${schema.projectRuntimeEnvVars.isSecret} OR ${schema.projectRuntimeEnvVars.secretRequestId} IS NOT NULL)`.mapWith(
            Boolean
          ),
        createdAt: schema.projectRuntimeEnvVars.createdAt,
        updatedAt: schema.projectRuntimeEnvVars.updatedAt,
        expiresAt: schema.projectRuntimeEnvVars.expiresAt,
        ...collectedProvenanceColumns(),
      })
      .from(schema.projectRuntimeEnvVars)
      .leftJoin(
        schema.runtimeSecretRequests,
        and(
          eq(schema.runtimeSecretRequests.id, schema.projectRuntimeEnvVars.secretRequestId),
          eq(schema.runtimeSecretRequests.projectId, schema.projectRuntimeEnvVars.projectId)
        )
      )
      .leftJoin(schema.users, eq(schema.users.id, schema.runtimeSecretRequests.resolvedBy))
      .where(eq(schema.projectRuntimeEnvVars.projectId, project.id))
      .orderBy(schema.projectRuntimeEnvVars.envKey),
    db
      .select({
        filePath: schema.projectRuntimeFiles.filePath,
        storedContent: sql<
          string | null
        >`CASE WHEN ${schema.projectRuntimeFiles.isSecret} THEN NULL ELSE ${schema.projectRuntimeFiles.storedContent} END`,
        isSecret: schema.projectRuntimeFiles.isSecret,
        createdAt: schema.projectRuntimeFiles.createdAt,
        updatedAt: schema.projectRuntimeFiles.updatedAt,
      })
      .from(schema.projectRuntimeFiles)
      .where(eq(schema.projectRuntimeFiles.projectId, project.id))
      .orderBy(schema.projectRuntimeFiles.filePath),
  ]);

  const now = Date.now();
  const envVars: ProjectRuntimeConfigResponse['envVars'] = [];
  for (const row of envRows) {
    let value: string | null = row.storedValue;
    if (row.isSecret) {
      value = null;
    }
    envVars.push({
      key: row.envKey,
      value,
      isSecret: row.isSecret,
      hasValue: true,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      expiresAt: isoOrNull(row.expiresAt),
      expired: row.expiresAt !== null && row.expiresAt <= now,
      collected: toCollectedProvenance(row),
    });
  }

  const files: ProjectRuntimeConfigResponse['files'] = [];
  for (const row of fileRows) {
    let content: string | null = row.storedContent;
    if (row.isSecret) {
      content = null;
    }
    files.push({
      path: row.filePath,
      content,
      isSecret: row.isSecret,
      hasValue: true,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  return { envVars, files };
}
