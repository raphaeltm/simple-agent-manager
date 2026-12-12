import type { UpdateProjectRequest } from '@simple-agent-manager/shared';
import {
  AGENT_CATALOG,
  DEVCONTAINER_CONFIG_NAME_MAX_LENGTH,
  DEVCONTAINER_CONFIG_NAME_REGEX,
  isValidAgentType,
  MAX_NODE_IDLE_TIMEOUT_MS,
  MAX_WORKSPACE_IDLE_TIMEOUT_MS,
  MIN_NODE_IDLE_TIMEOUT_MS,
  MIN_WORKSPACE_IDLE_TIMEOUT_MS,
  SCALING_PARAMS,
  VALID_PERMISSION_MODES,
  VALID_WORKSPACE_PROFILES,
} from '@simple-agent-manager/shared';
import { and, eq, ne } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { type Hono } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { toProjectResponse } from '../../lib/mappers';
import { getUserId } from '../../middleware/auth';
import { errors } from '../../middleware/error';
import { requireProjectCapability } from '../../middleware/project-auth';
import { jsonValidator, UpdateProjectSchema } from '../../schemas';
import { getExternalInstallationId } from '../../services/github-installation-ids';
import { serializeResourceRequirements } from '../../services/resource-requirements';
import {
  assertRepositoryAccess,
  normalizeProjectName,
  requireGitHubUserAccessToken,
  requireOwnedInstallation,
} from './_helpers';

const PROJECT_LIMITS = [
  ...SCALING_PARAMS,
  {
    key: 'workspaceIdleTimeoutMs',
    min: MIN_WORKSPACE_IDLE_TIMEOUT_MS,
    max: MAX_WORKSPACE_IDLE_TIMEOUT_MS,
  },
  { key: 'nodeIdleTimeoutMs', min: MIN_NODE_IDLE_TIMEOUT_MS, max: MAX_NODE_IDLE_TIMEOUT_MS },
];

export function registerProjectUpdateRoute(crudRoutes: Hono<{ Bindings: Env }>): void {
  crudRoutes.patch('/:id', jsonValidator(UpdateProjectSchema), async (c) => {
    const userId = getUserId(c);
    const projectId = c.req.param('id');
    const db = drizzle(c.env.DATABASE, { schema });
    const body = c.req.valid('json');

    const existing = await requireProjectCapability(db, projectId, userId, 'project:update');

    // UpdateProjectSchema strips unknown keys before the handler runs.
    if (Object.values(body).every((value) => value === undefined)) {
      throw errors.badRequest('At least one field is required');
    }

    const nextName = body.name === undefined ? existing.name : body.name.trim();
    const nextDefaultBranch =
      body.defaultBranch === undefined ? existing.defaultBranch : body.defaultBranch.trim();

    if (!nextName) {
      throw errors.badRequest('name cannot be empty');
    }
    if (!nextDefaultBranch) {
      throw errors.badRequest('defaultBranch cannot be empty');
    }

    const validVmSizes = ['small', 'medium', 'large'];
    if (body.defaultVmSize != null && !validVmSizes.includes(body.defaultVmSize)) {
      throw errors.badRequest('defaultVmSize must be small, medium, or large');
    }

    if (body.defaultAgentType != null && !isValidAgentType(body.defaultAgentType)) {
      throw errors.badRequest('defaultAgentType must be a valid agent type');
    }

    if (
      body.defaultWorkspaceProfile != null &&
      !VALID_WORKSPACE_PROFILES.includes(body.defaultWorkspaceProfile)
    ) {
      throw errors.badRequest('defaultWorkspaceProfile must be full or lightweight');
    }

    if (body.defaultDevcontainerConfigName != null) {
      if (
        !DEVCONTAINER_CONFIG_NAME_REGEX.test(body.defaultDevcontainerConfigName) ||
        body.defaultDevcontainerConfigName.length > DEVCONTAINER_CONFIG_NAME_MAX_LENGTH
      ) {
        throw errors.badRequest(
          'defaultDevcontainerConfigName must be alphanumeric with hyphens/underscores, max 128 chars'
        );
      }
    }

    // Validate agentDefaults: each key must be a valid agent type; each entry's permissionMode must be valid.
    // A null value for the whole map clears all project-level agent defaults.
    if (body.agentDefaults != null) {
      const validAgentTypes: Set<string> = new Set(AGENT_CATALOG.map((a) => a.id));
      for (const [agentType, entry] of Object.entries(body.agentDefaults)) {
        if (!validAgentTypes.has(agentType)) {
          throw errors.badRequest(`agentDefaults: unknown agent type '${agentType}'`);
        }
        if (!entry || typeof entry !== 'object') {
          throw errors.badRequest(`agentDefaults['${agentType}'] must be an object`);
        }
        if (
          entry.permissionMode != null &&
          !VALID_PERMISSION_MODES.includes(entry.permissionMode)
        ) {
          throw errors.badRequest(
            `agentDefaults['${agentType}'].permissionMode must be one of: ${VALID_PERMISSION_MODES.join(', ')}`
          );
        }
        if (entry.model != null && typeof entry.model !== 'string') {
          throw errors.badRequest(`agentDefaults['${agentType}'].model must be a string or null`);
        }
      }
    }

    for (const { key, min, max } of PROJECT_LIMITS) {
      const value = body[key as keyof UpdateProjectRequest];
      if (
        value != null &&
        (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
      ) {
        throw errors.badRequest(`${key} must be between ${min} and ${max}`);
      }
    }

    const resourceRequirementsJson =
      body.resourceRequirementsJson === undefined
        ? existing.resourceRequirementsJson
        : serializeResourceRequirements(body);

    // Only verify GitHub repository access for GitHub-backed projects.
    // Artifacts projects carry a sentinel installationId but must not be routed
    // through GitHub access verification (it would 404 on the sentinel).
    if (existing.installationId && existing.repoProvider !== 'artifacts') {
      const installation = await requireOwnedInstallation(db, existing.installationId, userId);
      const accessToken = await requireGitHubUserAccessToken(c, userId);
      await assertRepositoryAccess(
        accessToken,
        getExternalInstallationId(installation),
        existing.repository,
        userId
      );
    }

    const normalizedName = normalizeProjectName(nextName);

    const duplicateRows = await db
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(
        and(
          eq(schema.projects.userId, existing.userId),
          eq(schema.projects.normalizedName, normalizedName),
          ne(schema.projects.id, projectId)
        )
      )
      .limit(1);

    if (duplicateRows[0]) {
      throw errors.conflict('Project name must be unique per user');
    }

    // Only omission inherits the stored value. Explicit null clears an override.
    function setting<K extends keyof typeof body & keyof typeof existing>(key: K) {
      const value = body[key];
      return value === undefined ? existing[key] : value;
    }

    await db
      .update(schema.projects)
      .set({
        name: nextName,
        normalizedName,
        description:
          body.description === undefined ? existing.description : body.description?.trim() || null,
        defaultBranch: nextDefaultBranch,
        defaultVmSize: setting('defaultVmSize'),
        resourceRequirementsJson,
        defaultAgentType: setting('defaultAgentType'),
        defaultWorkspaceProfile: setting('defaultWorkspaceProfile'),
        defaultDevcontainerConfigName: setting('defaultDevcontainerConfigName'),
        agentDefaults:
          body.agentDefaults === undefined
            ? existing.agentDefaults
            : body.agentDefaults === null
              ? null
              : JSON.stringify(body.agentDefaults),
        workspaceIdleTimeoutMs: setting('workspaceIdleTimeoutMs'),
        nodeIdleTimeoutMs: setting('nodeIdleTimeoutMs'),
        taskExecutionTimeoutMs: setting('taskExecutionTimeoutMs'),
        maxConcurrentTasks: setting('maxConcurrentTasks'),
        maxDispatchDepth: setting('maxDispatchDepth'),
        maxSubTasksPerTask: setting('maxSubTasksPerTask'),
        warmNodeTimeoutMs: setting('warmNodeTimeoutMs'),
        nodeCpuThresholdPercent: setting('nodeCpuThresholdPercent'),
        nodeMemoryThresholdPercent: setting('nodeMemoryThresholdPercent'),
        maxTriggers: setting('maxTriggers'),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.projects.id, projectId));

    const rows = await db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId))
      .limit(1);

    const updated = rows[0];
    if (!updated) {
      throw errors.notFound('Project');
    }

    return c.json(toProjectResponse(updated));
  });
}
