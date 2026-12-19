/**
 * The trace write timeout is a budget for the whole capture, including reading the timeout
 * setting itself. A slow settings read must not add to the time a diagnosis waits.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const SETTING_READ_MS = 400;
const CONFIGURED_TIMEOUT_MS = 500;

vi.mock('../../../src/services/operations-telemetry-settings', () => ({
  resolveOperationsTelemetrySetting: () =>
    new Promise((resolve) => setTimeout(() => resolve(CONFIGURED_TIMEOUT_MS), SETTING_READ_MS)),
}));

const { recordDebugAgentTrace } = await import('../../../src/services/debug-agent-traces');
const { createDebugAgentTraceLog } = await import('../../../src/services/debug-agent-traces');
const { resolveDebugAgentConfig } = await import('../../../src/services/debug-agent-common');

function input() {
  return {
    driver: 'inline' as const,
    featureKey: 'platform-feedback-triage',
    config: resolveDebugAgentConfig({} as never),
    window: { errorId: null, startMs: 0, endMs: 1 },
    runId: null,
    diagnosisId: null,
    startedAt: null,
    messages: [],
    traceLog: createDebugAgentTraceLog(),
    usage: { turns: 0, inputTokens: 0, outputTokens: 0 },
    outcome: 'failed' as const,
    diagnosis: null,
    failure: { code: 'TURN_LIMIT', message: 'turn limit' },
  };
}

describe('debugging-agent trace write deadline', () => {
  afterEach(() => vi.restoreAllMocks());

  it('counts the settings read against the write budget', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const hang = () => new Promise(() => undefined);
    const env = {
      DATABASE: { prepare: () => ({ bind: () => ({ run: hang }) }) },
      R2: { put: hang },
    } as never;

    const started = Date.now();
    const result = await recordDebugAgentTrace(env, input());
    const elapsed = Date.now() - started;

    expect(result).toBeNull();
    // One budget: ~CONFIGURED_TIMEOUT_MS in total. Starting the clock after the read would take
    // SETTING_READ_MS + CONFIGURED_TIMEOUT_MS (~900 ms).
    expect(elapsed).toBeGreaterThanOrEqual(CONFIGURED_TIMEOUT_MS - 20);
    expect(elapsed).toBeLessThan(SETTING_READ_MS + CONFIGURED_TIMEOUT_MS - 150);
  });
});
