import {
  createPersistedTaskResourcePlanJson,
  mergeResourceRequirementLayers,
  type PlacementProjectDefaults,
  readPersistedTaskResourcePlan,
  ResourceRequirementsValidationError,
} from '@simple-agent-manager/scheduler-core';
import type { OrchestratorConfig, VMSize } from '@simple-agent-manager/shared';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { expectJsonRecord } from '../../lib/runtime-validation';
import { ulid } from '../../lib/ulid';
import { AppError } from '../../middleware/error';
import {
  CAPACITY_PLACEMENT_SNAPSHOT_SQL_ASSIGNMENTS,
  capacityPlacementSnapshotSqlValues,
} from '../../services/capacity-placement-snapshot';
import { resolveTaskStartPlacementCredentialAttribution } from '../../services/placement-resolver';
import * as projectDataService from '../../services/project-data';
import {
  resolveUnplannedTaskProfile,
  taskResourceLayers,
} from '../../services/task-resource-layers';
import { startTaskRunnerDO } from '../../services/task-runner-do';
import { logDecision } from './decision-log';

interface DispatchableTaskRow {
  id: string;
  title: string;
  description: string | null;
  user_id: string;
  output_branch: string | null;
  agent_profile_hint: string | null;
  skillId: string | null;
  updated_at: string;
  resourceRequirementPlanJson: string | null;
  resourceRequirementsJson: string | null;
  resourceRequirementsSource: string | null;
  resolvedReservationJson: string | null;
}

const ACTIVE_ADMISSION = `EXISTS (
  SELECT 1 FROM vm_task_admissions WHERE vm_task_admissions.task_id = tasks.id
    AND vm_task_admissions.state IN ('queued','waiting','provisioning_granted','provisioning','node_ready')
)`;
const UNCLAIMED = `scheduler_state = 'schedulable' AND status = 'queued'
  AND chat_session_id IS NULL AND NOT ${ACTIVE_ADMISSION}`;

function isMissionActive(sql: SqlStorage, missionId: string) {
  return (
    sql
      .exec("SELECT 1 FROM orchestrator_missions WHERE mission_id=? AND status='active'", missionId)
      .toArray().length > 0
  );
}

// Only an unchanged, unclaimed task can fail here. Record its reason and status together.
async function failUnclaimedTask(
  sql: SqlStorage,
  db: D1Database,
  task: DispatchableTaskRow,
  projectId: string,
  missionId: string,
  reason: string
) {
  if (!isMissionActive(sql, missionId)) return;
  const at = new Date().toISOString();
  const guard = `id=? AND project_id=? AND mission_id=? AND updated_at=? AND ${UNCLAIMED}
    AND EXISTS (SELECT 1 FROM missions WHERE id=tasks.mission_id AND project_id=tasks.project_id
                AND status IN ('planning','active'))`;
  const args = [task.id, projectId, missionId, task.updated_at];
  await db.batch([
    db
      .prepare(
        `INSERT INTO task_status_events (id,task_id,from_status,to_status,actor_type,reason,created_at)
      SELECT ?,id,status,'failed','system',?,? FROM tasks WHERE ${guard}`
      )
      .bind(ulid(), reason, at, ...args),
    db
      .prepare(
        `UPDATE tasks SET status='failed', scheduler_state='failed', error_message=?,
      completed_at=?, updated_at=? WHERE ${guard}`
      )
      .bind(reason, at, at, ...args),
  ]);
}

async function resolveDispatchPlacement(
  db: ReturnType<typeof drizzle<typeof schema>>,
  env: Env,
  project: PlacementProjectDefaults & { resourceRequirementsJson: string | null },
  task: DispatchableTaskRow
) {
  const identity = { projectId: project.id, userId: task.user_id, taskId: task.id };
  let resources;
  try {
    const plan = readPersistedTaskResourcePlan({ ...task, ...identity });
    const profile = await resolveUnplannedTaskProfile(
      db,
      env,
      {
        ...identity,
        agentProfileHint: task.agent_profile_hint,
        skillId: task.skillId,
      },
      plan
    );
    resources = {
      profile: profile && { profileId: profile.profileId, skillId: profile.skillId },
      resourceRequirements: plan.resolvedReservation
        ? plan.layers
        : mergeResourceRequirementLayers(taskResourceLayers(project, profile), plan.layers),
      resolvedReservationOverride: plan.resolvedReservation,
    };
  } catch (error) {
    if (
      error instanceof ResourceRequirementsValidationError ||
      (error instanceof AppError && [400, 404].includes(error.statusCode))
    ) {
      return { error: error.message, permanent: true };
    }
    throw error;
  }

  const result = await resolveTaskStartPlacementCredentialAttribution(
    db,
    {
      entryPoint: 'orchestrator-dispatch',
      ...identity,
      project,
      ...resources,
      credentialProjectPolicy: 'current-project',
      taskModeDefault: 'task',
    },
    { env }
  );
  if ('error' in result) {
    return { error: result.error, permanent: result.placementErrorCode === 'no-matching-os' };
  }
  return { ...result, layers: resources.resourceRequirements };
}

/**
 * Find schedulable tasks and auto-dispatch them via startTaskRunnerDO.
 * Respects concurrency limits from mission budget_config and per-cycle max.
 */
export async function autoDispatchSchedulableTasks(
  sql: SqlStorage,
  env: Env,
  projectId: string,
  missionId: string,
  config: OrchestratorConfig,
  now: number
): Promise<void> {
  // Re-read task states from D1 (fresh after recompute)
  const schedulableResult = await env.DATABASE.prepare(
    `SELECT id, title, description, user_id, output_branch, agent_profile_hint, updated_at,
            skill_id AS skillId, resource_requirement_plan_json AS resourceRequirementPlanJson,
            resource_requirements_json AS resourceRequirementsJson,
            resource_requirements_source AS resourceRequirementsSource,
            resolved_reservation_json AS resolvedReservationJson
     FROM tasks
     WHERE mission_id = ? AND ${UNCLAIMED}
     ORDER BY priority DESC, created_at ASC
     LIMIT ?`
  )
    .bind(missionId, config.maxDispatchesPerCycle)
    .all<DispatchableTaskRow>();

  const schedulable = schedulableResult.results ?? [];
  if (schedulable.length === 0) return;

  // Check concurrency limit: count currently active tasks in this mission
  const activeCountResult = await env.DATABASE.prepare(
    `SELECT COUNT(*) as cnt FROM tasks
     WHERE mission_id = ?
       AND (
         status IN ('in_progress', 'delegated')
         OR (status = 'queued' AND chat_session_id IS NOT NULL)
         OR ${ACTIVE_ADMISSION}
       )`
  )
    .bind(missionId)
    .first<{ cnt: number }>();

  const activeCount = activeCountResult?.cnt ?? 0;

  // Resolve max active tasks from mission budget_config
  const missionRow = await env.DATABASE.prepare('SELECT budget_config FROM missions WHERE id = ?')
    .bind(missionId)
    .first<{ budget_config: string | null }>();

  let maxActive = config.maxActiveTasksPerMission;
  if (missionRow?.budget_config) {
    try {
      const budget = expectJsonRecord(
        JSON.parse(missionRow.budget_config),
        'mission.budget_config'
      );
      if (typeof budget.maxActiveTasks === 'number' && budget.maxActiveTasks > 0) {
        maxActive = budget.maxActiveTasks;
      }
    } catch {
      // Invalid JSON — use default
    }
  }

  const slotsAvailable = Math.max(0, maxActive - activeCount);
  if (slotsAvailable === 0) {
    logDecision(
      sql,
      missionId,
      null,
      'skip',
      `${schedulable.length} schedulable task(s) held: concurrency limit reached (${activeCount}/${maxActive} active)`,
      now
    );
    return;
  }

  // Fetch project info (needed for startTaskRunnerDO)
  const projectRow = await env.DATABASE.prepare(
    `SELECT repository, installation_id, default_branch, default_vm_size, resource_requirements_json,
            default_agent_type, default_workspace_profile, default_devcontainer_config_name,
            task_execution_timeout_ms, node_cpu_threshold_percent,
            node_memory_threshold_percent, warm_node_timeout_ms
     FROM projects WHERE id = ?`
  )
    .bind(projectId)
    .first<{
      repository: string;
      installation_id: string;
      default_branch: string;
      default_vm_size: string | null;
      resource_requirements_json: string | null;
      default_agent_type: string | null;
      default_workspace_profile: string | null;
      default_devcontainer_config_name: string | null;
      task_execution_timeout_ms: number | null;
      node_cpu_threshold_percent: number | null;
      node_memory_threshold_percent: number | null;
      warm_node_timeout_ms: number | null;
    }>();

  if (!projectRow) {
    logDecision(sql, missionId, null, 'skip', 'Project not found — cannot dispatch', now);
    return;
  }

  const db = drizzle(env.DATABASE, { schema });
  const project = {
    id: projectId,
    defaultVmSize: projectRow.default_vm_size,
    resourceRequirementsJson: projectRow.resource_requirements_json,
    defaultWorkspaceProfile: projectRow.default_workspace_profile,
    defaultDevcontainerConfigName: projectRow.default_devcontainer_config_name,
    defaultAgentType: projectRow.default_agent_type,
  };
  const toDispatch = schedulable.slice(0, Math.min(slotsAvailable, config.maxDispatchesPerCycle));
  let dispatched = 0;

  for (const task of toDispatch) {
    // The cycle owns the new session until the runner accepts it. Its finally
    // stays inside the orchestrator's cycleLock, including the stop RPC await.
    let undispatchedSessionId: string | null = null;
    try {
      // Resolve user info for git config
      const userRow = await env.DATABASE.prepare(
        'SELECT name, email, github_id FROM users WHERE id = ?'
      )
        .bind(task.user_id)
        .first<{ name: string | null; email: string | null; github_id: string | null }>();

      const placementResolution = await resolveDispatchPlacement(db, env, project, task);
      if (placementResolution.error !== undefined) {
        const { permanent, error } = placementResolution;
        if (permanent)
          await failUnclaimedTask(sql, env.DATABASE, task, projectId, missionId, error);
        logDecision(sql, missionId, task.id, 'skip', error, now);
        continue;
      }
      const {
        placement,
        effectiveProvider,
        credentialAttributionUserId,
        credentialAttributionProjectId,
        credentialAttributionSource,
        capacityPoolSelection,
        capacityPlacementSnapshot,
      } = placementResolution;
      const {
        vmSize: resolvedVmSize,
        vmSizeSource,
        vmLocation: resolvedVmLocation,
        workspaceProfile: resolvedWorkspaceProfile,
        devcontainerConfigName: resolvedDevcontainerConfig,
        agentType: resolvedAgentType,
        resolvedReservation,
      } = placement;

      // Create chat session for the task
      const sessionId = await projectDataService.createSession(
        env,
        projectId,
        null,
        task.title,
        task.id,
        task.user_id
      );

      undispatchedSessionId = sessionId;

      if (task.description) {
        await projectDataService.persistMessage(
          env,
          projectId,
          sessionId,
          'user',
          task.description,
          null
        );
      }

      if (!isMissionActive(sql, missionId)) return;
      // Transition task to queued → provisioning via status update
      const dispatchTransition = await env.DATABASE.prepare(
        `UPDATE tasks
         SET status = 'queued',
             chat_session_id = ?,
             execution_step = 'node_selection',
             requested_vm_size = ?,
             requested_vm_size_source = ?,
             resource_requirements_source = ?,
             resource_requirement_plan_json = ?,
             resolved_reservation_json = ?,
             credential_attribution_user_id = ?,
             credential_attribution_project_id = ?,
             credential_attribution_source = ?,
             ${CAPACITY_PLACEMENT_SNAPSHOT_SQL_ASSIGNMENTS},
             updated_at = ?
         WHERE id = ? AND status='queued' AND (chat_session_id IS NULL OR chat_session_id = ?)
           AND EXISTS (SELECT 1 FROM missions WHERE missions.id=tasks.mission_id AND missions.status IN ('planning','active'))`
      )
        .bind(
          sessionId,
          resolvedVmSize,
          vmSizeSource,
          resolvedReservation.source,
          createPersistedTaskResourcePlanJson({
            layers: placementResolution.layers,
            resolvedReservation,
            requestedVmSize: resolvedVmSize,
            requestedVmSizeSource: vmSizeSource,
          }),
          JSON.stringify(resolvedReservation),
          credentialAttributionUserId,
          credentialAttributionProjectId,
          credentialAttributionSource,
          ...capacityPlacementSnapshotSqlValues(capacityPlacementSnapshot),
          new Date().toISOString(),
          task.id,
          sessionId
        )
        .run();
      if (!dispatchTransition.meta.changes) {
        throw new Error('Task was already bound to a different chat session');
      }

      // The cancellation marker can appear while the placement CAS is awaited.
      if (!isMissionActive(sql, missionId)) return;
      // Start the TaskRunner DO
      await startTaskRunnerDO(env, {
        taskId: task.id,
        projectId,
        userId: task.user_id,
        vmSize: resolvedVmSize,
        vmLocation: resolvedVmLocation,
        branch: projectRow.default_branch,
        defaultBranch: projectRow.default_branch,
        userName: userRow?.name ?? null,
        userEmail: userRow?.email ?? null,
        githubId: userRow?.github_id ?? null,
        taskTitle: task.title,
        taskDescription: task.description ?? null,
        repository: projectRow.repository,
        installationId: projectRow.installation_id,
        outputBranch: task.output_branch ?? null,
        projectDefaultVmSize: projectRow.default_vm_size as VMSize | null,
        chatSessionId: sessionId,
        agentType: resolvedAgentType,
        workspaceProfile: resolvedWorkspaceProfile,
        devcontainerConfigName: resolvedDevcontainerConfig,
        cloudProvider: placement.provider ?? effectiveProvider,
        explicitVmLocation: placement.explicitVmLocation === true,
        credentialAttributionUserId,
        credentialAttributionProjectId,
        credentialAttributionSource,
        agentProfileHint: task.agent_profile_hint ?? null,
        effort: null,
        projectScaling: {
          taskExecutionTimeoutMs: projectRow.task_execution_timeout_ms ?? null,
          nodeCpuThresholdPercent: projectRow.node_cpu_threshold_percent ?? null,
          nodeMemoryThresholdPercent: projectRow.node_memory_threshold_percent ?? null,
          warmNodeTimeoutMs: projectRow.warm_node_timeout_ms ?? null,
        },
        resolvedReservation,
        capacityPoolSelection,
        vmSizeSource,
      });

      undispatchedSessionId = null;

      // Record in scheduling_queue
      sql.exec(
        `INSERT INTO scheduling_queue (id, mission_id, task_id, scheduled_at, dispatched_at, reason)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ulid(),
        missionId,
        task.id,
        now,
        now,
        'auto-dispatch: task became schedulable'
      );

      logDecision(
        sql,
        missionId,
        task.id,
        'dispatch',
        `Auto-dispatched schedulable task (slot ${dispatched + 1}/${slotsAvailable})`,
        now
      );

      dispatched++;

      log.info('orchestrator.task_dispatched', {
        projectId,
        missionId,
        taskId: task.id,
        slot: dispatched,
        slotsAvailable,
      });
    } catch (err) {
      log.error('orchestrator.auto_dispatch_failed', {
        projectId,
        missionId,
        taskId: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
      logDecision(
        sql,
        missionId,
        task.id,
        'skip',
        `Auto-dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
        now
      );
    } finally {
      if (undispatchedSessionId !== null) {
        try {
          await projectDataService.stopSession(env, projectId, undispatchedSessionId);
        } catch (error) {
          log.error('orchestrator.dispatch_session_cleanup_failed', {
            projectId,
            missionId,
            taskId: task.id,
            sessionId: undispatchedSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  if (dispatched > 0) {
    // Update last_dispatch_at
    sql.exec(
      'UPDATE orchestrator_missions SET last_dispatch_at = ? WHERE mission_id = ?',
      now,
      missionId
    );
  }
}
