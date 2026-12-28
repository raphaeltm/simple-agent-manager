import {
  buildCapacityPoolSelection,
  PlacementResolutionError,
  preferCapacityCandidatesInLocation,
  resolveEffectiveNodeHostMemoryReserveMb,
  type TaskStartCapacityPoolSelection,
  type TaskStartPlacement,
} from '@simple-agent-manager/scheduler-core';
import type { drizzle } from 'drizzle-orm/d1';

import type * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { countPoolMachines } from './capacity-pool-machines';
import { resolveCapacityPoolPlacementSettings } from './capacity-pool-placement-settings';
import { resolveEffectiveDefaultCapacityPoolSummary } from './default-capacity-pools';

type Db = ReturnType<typeof drizzle<typeof schema>>;

export async function resolveTaskStartCapacityPoolSelection(
  db: Db,
  placement: TaskStartPlacement,
  options: { ensure?: boolean; failOpen?: boolean; env?: Env } = {}
): Promise<TaskStartCapacityPoolSelection | null> {
  if (placement.runtime.isInstantRuntime) return null;
  const requiredOs = placement.resolvedReservation.requiredOs;
  const needsMac = requiredOs === 'macos';
  const noMac = () =>
    new PlacementResolutionError(
      'no-eligible-capacity-candidate',
      'This task requires macOS. Add a Mac you own to the active compute pool or change Required OS.',
      []
    );

  try {
    const resolvedSettings = options.env
      ? await resolveCapacityPoolPlacementSettings(db, options.env)
      : null;
    const summary = await resolveEffectiveDefaultCapacityPoolSummary(db, {
      userId: placement.userId,
      projectId: placement.projectId,
      ensure: options.ensure ?? true,
      initializeOnly: true,
      env: options.env,
      // Allocation filters by the requested role; editor summaries hide deployment mirrors.
      workloadRoles: 'all',
      workloadRole: placement.workloadRole,
    });
    if (!summary) {
      if (needsMac) throw noMac();
      return null;
    }

    const selection = buildCapacityPoolSelection(
      summary,
      {
        ...placement,
        placementSettings: resolvedSettings?.placementSettings ?? placement.placementSettings,
      },
      placement.workloadRole,
      resolvedSettings?.placementSettings ?? placement.placementSettings ?? undefined,
      resolveEffectiveNodeHostMemoryReserveMb(options.env ?? {})
    );
    if (!selection) {
      if (needsMac) throw noMac();
      return null;
    }
    const machineCount =
      placement.workloadRole === 'workspace'
        ? await countPoolMachines(db, selection.poolId, placement.userId, requiredOs)
        : 0;
    if (needsMac && !machineCount) throw noMac();
    const hasCloudAccount = summary.sources.some((source) => source.status === 'active');
    if (
      requiredOs === 'linux' &&
      !machineCount &&
      !hasCloudAccount &&
      !selection.candidates.length
    ) {
      throw new PlacementResolutionError(
        'no-eligible-capacity-candidate',
        'This task requires Linux. Add a Linux machine or a cloud account to the active compute pool, or change Required OS.',
        []
      );
    }
    return {
      ...selection,
      machineCount,
      hasCloudAccount,
      ...(placement.preferredVmLocation
        ? {
            candidates: preferCapacityCandidatesInLocation(
              selection.candidates,
              placement.preferredVmLocation
            ),
          }
        : {}),
    };
  } catch (error) {
    if (options.failOpen === false || needsMac || error instanceof PlacementResolutionError)
      throw error;
    log.warn('placement_resolver.capacity_pool_unavailable', {
      taskId: placement.taskId,
      projectId: placement.projectId,
      userId: placement.userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
