/**
 * Which network leg each serial round trip of a warm fresh start crosses (rule 81 companion to
 * the round-trip budget in `task-runner-start-round-trips.test.ts`).
 *
 * Placing the TaskRunner near the D1 primary (`services/task-runner-placement.ts`) shortens
 * every D1 leg and lengthens every other leg the runner itself crosses (ProjectData and other
 * Durable Objects, the VM agent, GitHub). That trade only pays while D1 dominates the serial
 * path, so this pins the per-leg wave counts: a start path that grows its non-D1 legs fails here
 * and the placement decision must be revisited.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RoundTrip } from './helpers/round-trip-counter';
import { LATENCY_MS, runWarmStart, warmFreshStart } from './helpers/warm-start';

afterEach(() => {
  if (vi.isMockFunction(globalThis.fetch)) vi.mocked(globalThis.fetch).mockRestore();
});

type Leg = 'd1' | 'project_data' | 'other_do' | 'vm_agent' | 'github' | 'other_fetch';

function legOf(trip: RoundTrip): Leg {
  if (trip.kind === 'd1' || trip.kind === 'd1_batch') return 'd1';
  if (trip.kind === 'do')
    return trip.detail.startsWith('PROJECT_DATA.') ? 'project_data' : 'other_do';
  if (trip.detail.startsWith('vm ')) return 'vm_agent';
  if (trip.detail.startsWith('github ')) return 'github';
  return 'other_fetch';
}

/** Serial waves (as `serialDepth` groups them) and, per leg, the waves that wait on that leg. */
function legWaves(trips: RoundTrip[]): { waves: number; perLeg: Record<Leg, number> } {
  const sorted = [...trips].sort((a, b) => a.startedAt - b.startedAt);
  const waves: Set<Leg>[] = [];
  let waveStart = -Infinity;
  for (const trip of sorted) {
    if (trip.startedAt - waveStart >= LATENCY_MS / 2) {
      waves.push(new Set());
      waveStart = trip.startedAt;
    }
    waves[waves.length - 1]?.add(legOf(trip));
  }
  const perLeg: Record<Leg, number> = {
    d1: 0,
    project_data: 0,
    other_do: 0,
    vm_agent: 0,
    github: 0,
    other_fetch: 0,
  };
  for (const wave of waves) for (const leg of wave) perLeg[leg] += 1;
  return { waves: waves.length, perLeg };
}

/**
 * Measured with this harness on 2026-12-27 (warm start with a GitHub App configured). A wave
 * that waits on two legs at once counts under both.
 */
const LEG_WAVES: Record<string, Partial<Record<Leg, number>>> = {
  node_selection: { d1: 11 },
  workspace_creation: { d1: 18, project_data: 3, github: 4 },
  workspace_dispatch: { d1: 9, vm_agent: 1 },
  workspace_ready: { d1: 3 },
  agent_session: { d1: 17, project_data: 5, vm_agent: 2 },
};

const LEGS: Leg[] = ['d1', 'project_data', 'other_do', 'vm_agent', 'github', 'other_fetch'];

describe('TaskRunner warm fresh start legs', () => {
  it('waits mostly on D1, which is what placing the runner near the D1 primary shortens', async () => {
    const f = await warmFreshStart();
    const { phases } = await runWarmStart(f);
    // A new phase must be pinned here too, or its legs would go unchecked.
    expect([...phases.keys()].sort()).toEqual(Object.keys(LEG_WAVES).sort());
    let d1Waves = 0;
    let otherWaves = 0;
    for (const [step, pinned] of Object.entries(LEG_WAVES)) {
      const trips = phases.get(step);
      expect(trips, `phase ${step} recorded no trips`).toBeDefined();
      const { perLeg } = legWaves(trips ?? []);
      for (const leg of LEGS) {
        // A leg may get cheaper; it may not get more serial waves than measured.
        expect(perLeg[leg], `${step} ${leg} waves`).toBeLessThanOrEqual(pinned[leg] ?? 0);
      }
      d1Waves += perLeg.d1;
      otherWaves += LEGS.filter((leg) => leg !== 'd1').reduce((sum, leg) => sum + perLeg[leg], 0);
    }
    // Liveness: the harness really saw the start path, and D1 is most of it.
    expect(d1Waves).toBeGreaterThan(40);
    expect(d1Waves).toBeGreaterThan(otherWaves * 3);
  });
});
