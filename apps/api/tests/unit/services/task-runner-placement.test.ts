import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRequestScopedD1 } from '../../../src/lib/d1-session';
import {
  __resetTaskRunnerPlacementCacheForTest,
  locationHintForD1Region,
  resolveD1PrimaryLocationHint,
} from '../../../src/services/task-runner-placement';

type Meta = { served_by_region?: string; served_by_primary?: boolean };

/** A D1 binding whose `SELECT 1` reports `meta`, counting how often the primary is asked. */
function fakeD1(meta: Meta | (() => Meta)) {
  const run = vi.fn(async () => ({
    success: true,
    results: [{ one: 1 }],
    meta: typeof meta === 'function' ? meta() : meta,
  }));
  const binding = { prepare: vi.fn(() => ({ run })) } as unknown as D1Database;
  return { binding, run };
}

const HOUR = 3_600_000;
const TIMEOUT = 2_000;
const bindings: D1Database[] = [];
function tracked(binding: D1Database): D1Database {
  bindings.push(binding);
  return binding;
}

afterEach(() => {
  for (const binding of bindings.splice(0)) __resetTaskRunnerPlacementCacheForTest(binding);
});

describe('locationHintForD1Region', () => {
  it('maps every D1 region to its hint and refuses anything else', () => {
    expect(['WNAM', 'ENAM', 'WEUR', 'EEUR', 'APAC', 'OC'].map(locationHintForD1Region)).toEqual([
      'wnam',
      'enam',
      'weur',
      'eeur',
      'apac',
      'oc',
    ]);
    expect(locationHintForD1Region('XNAM')).toBeNull();
    expect(locationHintForD1Region('')).toBeNull();
    expect(locationHintForD1Region(null)).toBeNull();
    expect(locationHintForD1Region(undefined)).toBeNull();
  });
});

describe('resolveD1PrimaryLocationHint', () => {
  it('derives the hint from the region the primary reports', async () => {
    const { binding } = fakeD1({ served_by_region: 'ENAM', served_by_primary: true });
    expect(await resolveD1PrimaryLocationHint(tracked(binding), HOUR, TIMEOUT)).toBe('enam');
  });

  it('gives no hint when a replica answered, since that region says nothing about the primary', async () => {
    const { binding } = fakeD1({ served_by_region: 'WEUR', served_by_primary: false });
    expect(await resolveD1PrimaryLocationHint(tracked(binding), HOUR, TIMEOUT)).toBeNull();
  });

  it('gives no hint for a region with no matching location hint', async () => {
    const { binding } = fakeD1({ served_by_region: 'MARS', served_by_primary: true });
    expect(await resolveD1PrimaryLocationHint(tracked(binding), HOUR, TIMEOUT)).toBeNull();
  });

  it('gives no hint when D1 reports no region (older runtimes, local D1)', async () => {
    const { binding } = fakeD1({});
    expect(await resolveD1PrimaryLocationHint(tracked(binding), HOUR, TIMEOUT)).toBeNull();
  });

  it('asks the primary once per TTL and shares one lookup between concurrent starts', async () => {
    const { binding, run } = fakeD1({ served_by_region: 'WNAM', served_by_primary: true });
    tracked(binding);
    const results = await Promise.all([
      resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT),
      resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT),
      resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT),
    ]);
    expect(results).toEqual(['wnam', 'wnam', 'wnam']);
    expect(await resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT)).toBe('wnam');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('looks again once the TTL has passed, so a moved primary is followed', async () => {
    let region = 'WNAM';
    const { binding, run } = fakeD1(() => ({ served_by_region: region, served_by_primary: true }));
    tracked(binding);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT)).toBe('wnam');
    region = 'ENAM';
    now.mockReturnValue(1_000_000 + HOUR - 1);
    expect(await resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT)).toBe('wnam');
    now.mockReturnValue(1_000_000 + HOUR);
    expect(await resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT)).toBe('enam');
    expect(run).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it('fails open to no hint on a failed lookup and does not cache the failure', async () => {
    let fail = true;
    const run = vi.fn(async () => {
      if (fail) throw new Error('D1_ERROR: network connection lost');
      return {
        success: true,
        results: [],
        meta: { served_by_region: 'WNAM', served_by_primary: true },
      };
    });
    const binding = tracked({ prepare: vi.fn(() => ({ run })) } as unknown as D1Database);
    expect(await resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT)).toBeNull();
    fail = false;
    expect(await resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT)).toBe('wnam');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('gives no hint at the deadline when the lookup hangs, and the next start looks again', async () => {
    vi.useFakeTimers();
    try {
      let hang = true;
      const run = vi.fn(() =>
        hang
          ? new Promise<never>(() => undefined)
          : Promise.resolve({
              success: true,
              results: [],
              meta: { served_by_region: 'ENAM', served_by_primary: true },
            })
      );
      const binding = tracked({ prepare: vi.fn(() => ({ run })) } as unknown as D1Database);
      // Two concurrent starts share the hung flight; both give up on their own timers.
      const first = resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT);
      const second = resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT);
      await vi.advanceTimersByTimeAsync(TIMEOUT + 500);
      expect(await first).toBeNull();
      expect(await second).toBeNull();
      expect(run).toHaveBeenCalledTimes(1);
      // The abandoned flight is dropped, so the next start is not stuck behind it.
      hang = false;
      expect(await resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT)).toBe('enam');
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives no hint, never the expired one, when a re-lookup after the TTL fails', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      let fail = false;
      const run = vi.fn(async () => {
        if (fail) throw new Error('D1_ERROR: network connection lost');
        return {
          success: true,
          results: [],
          meta: { served_by_region: 'WNAM', served_by_primary: true },
        };
      });
      const binding = tracked({ prepare: vi.fn(() => ({ run })) } as unknown as D1Database);
      expect(await resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT)).toBe('wnam');
      now.mockReturnValue(start + HOUR + 1);
      fail = true;
      expect(await resolveD1PrimaryLocationHint(binding, HOUR, TIMEOUT)).toBeNull();
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('shares one lookup across request-scoped facades and sends it on the raw binding', async () => {
    const run = vi.fn(async () => ({
      success: true,
      results: [],
      meta: { served_by_region: 'ENAM', served_by_primary: true },
    }));
    const sessionRun = vi.fn();
    const raw = tracked({
      prepare: vi.fn(() => ({ run })),
      withSession: vi.fn(() => ({ prepare: vi.fn(() => ({ run: sessionRun })) })),
    } as unknown as D1Database);
    const first = createRequestScopedD1(raw, 'first-primary');
    const second = createRequestScopedD1(raw, 'first-primary');
    expect(first).not.toBe(raw);
    expect(await resolveD1PrimaryLocationHint(first, HOUR, TIMEOUT)).toBe('enam');
    expect(await resolveD1PrimaryLocationHint(second, HOUR, TIMEOUT)).toBe('enam');
    expect(run).toHaveBeenCalledTimes(1);
    expect(sessionRun).not.toHaveBeenCalled();
  });
});
