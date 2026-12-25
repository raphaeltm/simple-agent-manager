/**
 * The session summary sync is a trailing debounce with a maximum wait: a project that keeps
 * writing still syncs (`SummarySyncScheduler`), so a request for attention in one chat reaches
 * the inbox while another chat in the same project streams.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SummarySyncScheduler } from '../../src/do/summary-sync-schedule';

describe('SummarySyncScheduler', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('runs once, one debounce after the last write of a short burst', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new SummarySyncScheduler(run);
    scheduler.schedule(undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    scheduler.schedule(undefined);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledOnce();
  });

  it('still runs within three debounces while writes keep arriving every two seconds', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new SummarySyncScheduler(run);
    const runsAt: number[] = [];
    run.mockImplementation(async () => {
      runsAt.push(Date.now());
    });
    const start = Date.now();
    // An agent streaming flushes about every 2 s, for a minute: before the cap this never ran.
    for (let elapsed = 0; elapsed < 60_000; elapsed += 2_000) {
      scheduler.schedule(undefined);
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(runsAt.length).toBeGreaterThanOrEqual(3);
    expect(runsAt[0]! - start).toBeLessThanOrEqual(15_000);
    for (let index = 1; index < runsAt.length; index += 1)
      expect(runsAt[index]! - runsAt[index - 1]!).toBeLessThanOrEqual(15_000 + 2_000);
    // At most once per cap, so a busy project does not sync on every write.
    expect(runsAt.length).toBeLessThanOrEqual(5);
  });

  it('uses the configured debounce, and falls back to the default for an unparseable one', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new SummarySyncScheduler(run);
    scheduler.schedule('100');
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledOnce();
    scheduler.schedule('not a number');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('starts a fresh wait for writes after a sync began', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = new SummarySyncScheduler(run);
    scheduler.schedule(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    scheduler.schedule(undefined);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
