/**
 * Round-trip budget for a warm fresh start through the real TaskRunner (rule 60).
 *
 * A chat started on a running, ready VM node goes node_selection → workspace_creation →
 * workspace_dispatch → workspace_ready → agent_session → running. Every step is the real step
 * handler against real D1 and real Durable Objects; only the VM agent and GitHub are fetch
 * doubles. Each D1 statement or batch, Durable Object RPC and fetch is one round trip, and on
 * production D1 each costs ~150 ms regardless of the SQL. Every trip waits a simulated latency,
 * so the test measures the round trips a phase waits for in sequence: concurrent trips count
 * once. The start path had no budget; this test fails when a phase grows past its own.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { describeTrips, runWarmStart, warmFreshStart } from './helpers/warm-start';

afterEach(() => {
  if (vi.isMockFunction(globalThis.fetch)) vi.mocked(globalThis.fetch).mockRestore();
});

/**
 * Serial round trips each phase may wait for on a warm fresh start (rule 60). Measured with
 * this harness on 2026-12-27: before the start-path work the phases waited for 14, 30, 11, 3
 * and 35 (93), and after it for 11, 20, 10, 3 and 24 (68). Those figures had no GitHub App,
 * so the output branch was never created. The fixture now creates it, which adds 4 serial trips
 * to workspace_creation (credential reads, installation token, branch lookup, base ref, ref
 * create; the token is minted behind the session-link gate), and 1 more because the remote ref
 * create waits for the output-branch D1 write, so a failed write never leaves a remote ref.
 * The budget is the measured value,
 * so any added serial round trip on the start path fails here and must be justified.
 * node_selection includes the one `platform_settings` read the per-isolate settings cache makes
 * on its first use.
 */
const SERIAL_BUDGET: Record<string, number> = {
  node_selection: 11,
  workspace_creation: 25,
  workspace_dispatch: 10,
  workspace_ready: 3,
  agent_session: 24,
};

describe('TaskRunner warm fresh start round trips', () => {
  it('stays inside the per-phase serial round-trip budget', async () => {
    const f = await warmFreshStart();
    const { counter, phases } = await runWarmStart(f);
    const measured = Object.fromEntries(
      [...phases.entries()].map(([step, trips]) => [step, counter.serialDepth(trips)])
    );
    const report = [...phases.entries()]
      .map(
        ([step, trips]) =>
          `## ${step}: ${trips.length} trips, serial ${measured[step]}\n${describeTrips(trips)}`
      )
      .join('\n\n');
    expect(Object.keys(measured).sort()).toEqual(Object.keys(SERIAL_BUDGET).sort());
    for (const [step, budget] of Object.entries(SERIAL_BUDGET)) {
      expect({ step, serial: measured[step] }, report).toEqual({
        step,
        serial: Math.min(measured[step] ?? Infinity, budget),
      });
    }
  });
});
