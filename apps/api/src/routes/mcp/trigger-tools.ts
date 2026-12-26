/**
 * MCP trigger management tool — update_trigger.
 * Create/delete live in focused modules and are re-exported for compatibility.
 */
import {
  cronToHumanReadable,
  cronToNextFire,
  validateCronExpression,
} from '@simple-agent-manager/cron';
import {
  ResourceRequirementsValidationError,
  serializeModernResourceRequirementsInput,
  serializeResourceRequirementsInput,
} from '@simple-agent-manager/scheduler-core';
import {
  DEFAULT_CRON_MIN_INTERVAL_MINUTES,
  DEFAULT_CRON_TEMPLATE_MAX_LENGTH,
  DEFAULT_TRIGGER_MAX_CONCURRENT_LIMIT,
  DEFAULT_TRIGGER_NAME_MAX_LENGTH,
} from '@simple-agent-manager/shared';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { parsePositiveInt } from '../../lib/route-helpers';
import { AppError } from '../../middleware/error';
import {
  assertGitHubTriggerConfigExists,
  readGitHubTriggerConfig,
  validateGitHubTriggerQueueConfig,
} from '../../services/github-trigger-config';
import { clearTriggerPageCaches } from '../../services/trigger-cache';
import {
  assertKeepsAgentProfile,
  validateTriggerSourceFields,
} from '../../services/trigger-create';
import {
  INVALID_PARAMS,
  jsonRpcError,
  type JsonRpcResponse,
  jsonTextResult,
  type McpTokenData,
  sanitizeUserInput,
} from './_helpers';
import { resolveOwnedTrigger, type TriggerDbRow, triggerResponse } from './trigger-tool-shared';

const VALID_TRIGGER_STATUSES = new Set(['active', 'paused', 'disabled']);
const VALID_TASK_MODES = new Set(['task', 'conversation']);
const VALID_VM_SIZES = new Set(['small', 'medium', 'large']);

export async function handleUpdateTrigger(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const invalid = (message: string) => jsonRpcError(requestId, INVALID_PARAMS, message);
  const ownedTrigger = await resolveOwnedTrigger(requestId, params, tokenData, env, 'update');
  if (!ownedTrigger.ok) return ownedTrigger.response;
  const { triggerId, trigger: existingTrigger } = ownedTrigger;
  let githubConfig: Awaited<ReturnType<typeof validateGitHubTriggerQueueConfig>> | undefined;
  try {
    validateTriggerSourceFields(existingTrigger.source_type, params);
    assertKeepsAgentProfile(existingTrigger.source_type, params.agentProfileId);
    if (params.sourceType !== undefined) return invalid('sourceType cannot be changed');
    if (params.githubConfig !== undefined) {
      githubConfig = await validateGitHubTriggerQueueConfig(env, params.githubConfig);
      await assertGitHubTriggerConfigExists(drizzle(env.DATABASE, { schema }), triggerId);
    }
  } catch (error) {
    if (error instanceof AppError) return invalid(error.message);
    throw error;
  }
  const updatedAt = new Date().toISOString();
  const updates: string[] = [];
  const values: unknown[] = [];
  // Only fixed column names enter SQL. All caller values use bound parameters.
  function set<K extends keyof TriggerDbRow>(column: K, value: TriggerDbRow[K]) {
    updates.push(`${column} = ?`);
    values.push(value);
  }
  set('updated_at', updatedAt);
  const bodyFields = Object.keys(params).filter((key) => key !== 'triggerId');

  if (params.name !== undefined) {
    const maxNameLength = parsePositiveInt(
      env.TRIGGER_NAME_MAX_LENGTH,
      DEFAULT_TRIGGER_NAME_MAX_LENGTH
    );
    if (typeof params.name !== 'string') {
      return invalid('name must be a string');
    }
    const name = sanitizeUserInput(params.name.trim());
    if (!name) {
      return invalid('name cannot be empty');
    }
    if (name.length > maxNameLength) {
      return invalid(`name must be ${maxNameLength} characters or less`);
    }
    if (name !== existingTrigger.name) {
      const existingName = await env.DATABASE.prepare(
        'SELECT id FROM triggers WHERE project_id = ? AND name = ? AND id != ? LIMIT 1'
      )
        .bind(tokenData.projectId, name, triggerId)
        .first<{ id: string }>();
      if (existingName) {
        return invalid(`Trigger "${name}" already exists in this project`);
      }
    }
    set('name', name);
  }

  if (params.description !== undefined) {
    if (params.description !== null && typeof params.description !== 'string') {
      return invalid('description must be a string or null');
    }
    set(
      'description',
      params.description === null ? null : sanitizeUserInput(params.description.trim())
    );
  }

  if (params.skipIfRunning !== undefined) {
    if (typeof params.skipIfRunning !== 'boolean') {
      return invalid('skipIfRunning must be a boolean');
    }
    set('skip_if_running', params.skipIfRunning ? 1 : 0);
  }

  for (const [field, column, lookup] of [
    [
      'agentProfileId',
      'agent_profile_id',
      'SELECT id FROM agent_profiles WHERE id = ? AND project_id = ? LIMIT 1',
    ],
    ['skillId', 'skill_id', 'SELECT id FROM skills WHERE id = ? AND project_id = ? LIMIT 1'],
  ] as const) {
    const value = params[field];
    if (value === undefined) continue;
    if (value !== null && typeof value !== 'string') {
      return invalid(`${field} must be a string or null`);
    }
    const id = value?.trim() ?? null;
    if (id) {
      const match = await env.DATABASE.prepare(lookup)
        .bind(id, tokenData.projectId)
        .first<{ id: string }>();
      if (!match) return invalid(`${field} not found in this project`);
    }
    set(column, id);
  }

  if (params.taskMode !== undefined) {
    if (typeof params.taskMode !== 'string' || !VALID_TASK_MODES.has(params.taskMode)) {
      return invalid('taskMode must be "task" or "conversation"');
    }
    set('task_mode', params.taskMode);
  }

  if (params.vmSizeOverride !== undefined) {
    if (
      params.vmSizeOverride !== null &&
      (typeof params.vmSizeOverride !== 'string' || !VALID_VM_SIZES.has(params.vmSizeOverride))
    ) {
      return invalid('vmSizeOverride must be "small", "medium", "large", or null');
    }
    set('vm_size_override', params.vmSizeOverride);
  }

  if (params.resourceRequirements !== undefined || params.resourceRequirementsJson !== undefined) {
    try {
      const resourceRequirementsJson =
        params.resourceRequirements !== undefined
          ? serializeModernResourceRequirementsInput(params.resourceRequirements)
          : serializeResourceRequirementsInput(
              params.resourceRequirementsJson,
              'resourceRequirementsJson'
            );
      set('resource_requirements_json', resourceRequirementsJson);
    } catch (err) {
      if (err instanceof ResourceRequirementsValidationError) {
        return invalid(err.message);
      }
      throw err;
    }
  }

  if (params.maxConcurrent !== undefined) {
    if (typeof params.maxConcurrent !== 'number' || !Number.isInteger(params.maxConcurrent)) {
      return invalid('maxConcurrent must be an integer');
    }
    const maxConcurrentLimit = parsePositiveInt(
      env.TRIGGER_MAX_CONCURRENT_LIMIT,
      DEFAULT_TRIGGER_MAX_CONCURRENT_LIMIT
    );
    if (params.maxConcurrent < 1 || params.maxConcurrent > maxConcurrentLimit) {
      return invalid(`maxConcurrent must be between 1 and ${maxConcurrentLimit}`);
    }
    set('max_concurrent', params.maxConcurrent);
  }

  if (params.promptTemplate !== undefined) {
    if (typeof params.promptTemplate !== 'string') {
      return invalid('promptTemplate must be a string');
    }
    const maxTemplateLength = parsePositiveInt(
      env.CRON_TEMPLATE_MAX_LENGTH,
      DEFAULT_CRON_TEMPLATE_MAX_LENGTH
    );
    if (params.promptTemplate.length > maxTemplateLength) {
      return invalid(`promptTemplate must be ${maxTemplateLength} characters or less`);
    }
    set('prompt_template', params.promptTemplate);
  }

  let recomputeNextFire = false;
  let newCronExpression = existingTrigger.cron_expression;
  let newTimezone = existingTrigger.cron_timezone ?? 'UTC';
  let cronHumanReadable = newCronExpression
    ? cronToHumanReadable(newCronExpression, newTimezone)
    : undefined;

  if (params.cronExpression !== undefined) {
    if (typeof params.cronExpression !== 'string' || !params.cronExpression.trim()) {
      return invalid('cronExpression must be a non-empty string');
    }
    const cronExpression = params.cronExpression.trim();
    const minInterval = parsePositiveInt(
      env.CRON_MIN_INTERVAL_MINUTES,
      DEFAULT_CRON_MIN_INTERVAL_MINUTES
    );
    const validation = validateCronExpression(cronExpression, minInterval);
    if (!validation.valid) {
      return invalid(`Invalid cron expression: ${validation.error}`);
    }
    set('cron_expression', cronExpression);
    newCronExpression = cronExpression;
    recomputeNextFire = true;
  }

  if (params.cronTimezone !== undefined) {
    if (typeof params.cronTimezone !== 'string' || !params.cronTimezone.trim()) {
      return invalid('cronTimezone must be a non-empty string');
    }
    const cronTimezone = params.cronTimezone.trim();
    try {
      Intl.DateTimeFormat('en-US', { timeZone: cronTimezone });
    } catch {
      return invalid(`Invalid timezone: ${cronTimezone}`);
    }
    set('cron_timezone', cronTimezone);
    newTimezone = cronTimezone;
    recomputeNextFire = true;
  }

  if (params.status !== undefined) {
    if (typeof params.status !== 'string' || !VALID_TRIGGER_STATUSES.has(params.status)) {
      return invalid('status must be "active", "paused", or "disabled"');
    }
    set('status', params.status);
    if (params.status === 'paused' || params.status === 'disabled') {
      set('next_fire_at', null);
    } else if (existingTrigger.status === 'paused' || existingTrigger.status === 'disabled') {
      updates.push('auto_pause_reset_sequence = next_execution_sequence');
      recomputeNextFire = true;
    }
  }

  const effectiveStatus =
    typeof params.status === 'string' ? params.status : existingTrigger.status;
  if (recomputeNextFire) {
    cronHumanReadable = newCronExpression
      ? cronToHumanReadable(newCronExpression, newTimezone)
      : undefined;
  }
  if (recomputeNextFire && effectiveStatus === 'active' && newCronExpression) {
    set('next_fire_at', cronToNextFire(newCronExpression, newTimezone));
  }

  async function response(row: TriggerDbRow) {
    return jsonTextResult(requestId, {
      ...triggerResponse(row, cronHumanReadable),
      githubConfig:
        row.source_type === 'github'
          ? await readGitHubTriggerConfig(drizzle(env.DATABASE, { schema }), triggerId)
          : undefined,
    });
  }

  if (bodyFields.length === 0) return response(existingTrigger);

  const triggerUpdate = env.DATABASE.prepare(
    `UPDATE triggers SET ${updates.join(', ')} WHERE id = ? AND project_id = ?`
  ).bind(...values, triggerId, tokenData.projectId);
  if (githubConfig !== undefined) {
    // D1 batch is atomic: metadata and source configuration cannot diverge.
    const config = githubConfig;
    await env.DATABASE.batch([
      triggerUpdate,
      env.DATABASE.prepare(
        'UPDATE github_trigger_configs SET event_type = ?, filters_json = ?, subject_affinity = COALESCE(?, subject_affinity), queue_max_pending = COALESCE(?, queue_max_pending), queue_ttl_seconds = COALESCE(?, queue_ttl_seconds), updated_at = ? WHERE trigger_id = ?'
      ).bind(
        config.eventType,
        JSON.stringify(config.filters),
        config.subjectAffinity === undefined ? null : Number(config.subjectAffinity),
        config.queueMaxPending ?? null,
        config.queueTtlSeconds ?? null,
        updatedAt,
        triggerId
      ),
    ]);
  } else {
    await triggerUpdate.run();
  }

  const updated = await env.DATABASE.prepare(
    `SELECT id, project_id, name, description, status, source_type, cron_expression,
      cron_timezone, skip_if_running, prompt_template, agent_profile_id, skill_id,
      task_mode, vm_size_override, resource_requirements_json, max_concurrent, next_fire_at,
      created_at, updated_at
     FROM triggers
     WHERE id = ? AND project_id = ?
     LIMIT 1`
  )
    .bind(triggerId, tokenData.projectId)
    .first<TriggerDbRow>();

  if (!updated) {
    log.error('mcp.update_trigger_lost_scope', {
      triggerId,
      projectId: tokenData.projectId,
      action: 'rejected',
    });
    return invalid('Trigger not found in this project');
  }

  clearTriggerPageCaches(tokenData.projectId);
  log.info('mcp.update_trigger', {
    triggerId,
    projectId: tokenData.projectId,
    userId: tokenData.userId,
    fields: bodyFields,
  });

  return response(updated);
}

export { handleCreateTrigger } from './trigger-create-tool';
export { handleDeleteTrigger } from './trigger-delete-tool';
export { handleGetTrigger } from './trigger-get-tool';
export { handleListTriggers } from './trigger-list-tool';
