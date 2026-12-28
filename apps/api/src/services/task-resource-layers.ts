import {
  collectStoredResourceRequirementLayers,
  createPersistedTaskResourcePlanJson,
  firstResourceRequirementLayerJson,
  mergeResourceRequirementLayers,
  type PersistedTaskResourcePlanReadResult,
  ResourceRequirementsValidationError,
} from '@simple-agent-manager/scheduler-core';
import {
  type ResolvedSkillProfile,
  resolveResourceReservation,
  type ResourceRequirements,
} from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { errors } from '../middleware/error';
import { INSTANT_MACOS_CONFLICT } from './required-os';
import { resolveSkillProfile } from './skills';

/** Draft and mission tasks may carry only a hint. Never re-read defaults over a saved plan. */
export async function resolveUnplannedTaskProfile(
  db: Parameters<typeof resolveSkillProfile>[0],
  env: Env,
  task: {
    projectId: string;
    userId: string;
    agentProfileHint?: string | null;
    skillId?: string | null;
  },
  plan: PersistedTaskResourcePlanReadResult
): Promise<ResolvedSkillProfile | null> {
  if (plan.resolvedReservation || (!task.agentProfileHint && !task.skillId)) return null;
  return resolveSkillProfile(
    db,
    task.projectId,
    task.agentProfileHint,
    task.skillId,
    task.userId,
    env,
    { allowLegacyAgentTypeHint: Boolean(task.agentProfileHint) }
  );
}

/** Both chat entry points must see the same lower layers as a VM submission. */
export function taskResourceLayers(
  project: { resourceRequirementsJson: string | null },
  profile: ResolvedSkillProfile | null,
  task?: ResourceRequirements
) {
  try {
    return mergeResourceRequirementLayers(
      collectStoredResourceRequirementLayers({
        skill: profile?.skillId ? profile.resourceRequirementsJson : null,
        agentProfile:
          profile?.agentProfileResourceRequirementsJson ??
          (profile?.skillId ? null : profile?.resourceRequirementsJson),
        project: project.resourceRequirementsJson,
      }),
      { task }
    );
  } catch (error) {
    if (error instanceof ResourceRequirementsValidationError)
      throw errors.badRequest(error.message);
    throw error;
  }
}

export function hasVmResourceOverrides(requirements?: object): boolean {
  return !!requirements && Object.keys(requirements).some((field) => field !== 'requiredOs');
}

/** Freeze the inherited OS before launch so even a failed Instant start can retry its original plan. */
export function instantTaskResourceFields(input: {
  project: { id: string; resourceRequirementsJson: string | null };
  profile: ResolvedSkillProfile | null;
  task?: ResourceRequirements;
  taskId: string;
  userId: string;
}) {
  const { project, profile, task, taskId, userId } = input;
  if (hasVmResourceOverrides(task)) {
    throw errors.badRequest(
      'Instant containers cannot use VM resource overrides. Clear the overrides or choose a VM profile.'
    );
  }
  const layers = taskResourceLayers(project, profile, task);
  const resolvedReservation = resolveResourceReservation(layers, {
    taskId,
    userId,
    projectId: project.id,
    skillId: profile?.skillId ?? undefined,
    agentProfileId: profile?.profileId ?? undefined,
  });
  if (resolvedReservation.requiredOs === 'macos') throw errors.badRequest(INSTANT_MACOS_CONFLICT);
  if (!resolvedReservation.requiredOs) return {};
  return {
    resourceRequirementsJson: firstResourceRequirementLayerJson(layers),
    resourceRequirementsSource: resolvedReservation.source,
    resourceRequirementPlanJson: createPersistedTaskResourcePlanJson({
      layers,
      resolvedReservation,
    }),
    resolvedReservationJson: JSON.stringify(resolvedReservation),
  };
}
