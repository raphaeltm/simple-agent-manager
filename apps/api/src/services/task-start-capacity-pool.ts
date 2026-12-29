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

/** Only a pool with an enrolled Mac can satisfy macOS. Other tasks can use direct placement. */
function noMacError() {
  return new PlacementResolutionError(
    'no-matching-os',
    'This task requires macOS. Add a Mac you own to the active compute pool or change Required OS.',
    []
  );
}

function checkPoolCapacity(
  requiredOs: TaskStartPlacement['resolvedReservation']['requiredOs'],
  machineCount: number,
  hasCloudCapacity: boolean
) {
  if (machineCount) return;
  if (requiredOs === 'macos') throw noMacError();
  if (requiredOs === 'linux' && !hasCloudCapacity) {
    throw new PlacementResolutionError(
      'no-matching-os',
      'This task requires Linux. Add a Linux machine or a cloud account to the active compute pool, or change Required OS.',
      []
    );
  }
}

export async function resolveTaskStartCapacityPoolSelection(
  db: Db,
  placement: TaskStartPlacement,
  options: { ensure?: boolean; failOpen?: boolean; env?: Env } = {}
): Promise<TaskStartCapacityPoolSelection | null> {
  if (placement.runtime.isInstantRuntime) return null;
  const requiredOs = placement.resolvedReservation.requiredOs;
  const needsMac = requiredOs === 'macos';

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
    const placementSettings = resolvedSettings?.placementSettings ?? placement.placementSettings;
    const selection =
      summary &&
      buildCapacityPoolSelection(
        summary,
        { ...placement, placementSettings },
        placement.workloadRole,
        placementSettings ?? undefined,
        resolveEffectiveNodeHostMemoryReserveMb(options.env ?? {})
      );
    if (!summary || !selection) {
      if (needsMac) throw noMacError();
      return null;
    }
    const machineCount =
      placement.workloadRole === 'workspace'
        ? await countPoolMachines(db, selection.poolId, placement.userId, requiredOs)
        : 0;
    const hasCloudAccount = summary.sources.some((source) => source.status === 'active');
    checkPoolCapacity(requiredOs, machineCount, hasCloudAccount || selection.candidates.length > 0);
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
