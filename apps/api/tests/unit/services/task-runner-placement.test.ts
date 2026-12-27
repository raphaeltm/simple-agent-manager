import { afterEach, describe, expect, it, vi } from 'vitest';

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
    expect(await resolveD1PrimaryLocationHint(tracked(binding), HOUR)).toBe('enam');
  });

  it('gives no hint when a replica answered, since that region says nothing about the primary', async () => {
    const { binding } = fakeD1({ served_by_region: 'WEUR', served_by_primary: false });
    expect(await resolveD1PrimaryLocationHint(tracked(binding), HOUR)).toBeNull();
  });

  it('gives no hint for a region with no matching location hint', async () => {
    const { binding } = fakeD1({ served_by_region: 'MARS', served_by_primary: true });
    expect(await resolveD1PrimaryLocationHint(tracked(binding), HOUR)).toBeNull();
  });

  it('gives no hint when D1 reports no region (older runtimes, local D1)', async () => {
    const { binding } = fakeD1({});
    expect(await resolveD1PrimaryLocationHint(tracked(binding), HOUR)).toBeNull();
  });

  it('asks the primary once per TTL and shares one lookup between concurrent starts', async () => {
    const { binding, run } = fakeD1({ served_by_region: 'WNAM', served_by_primary: true });
    tracked(binding);
    const results = await Promise.all([
      resolveD1PrimaryLocationHint(binding, HOUR),
      resolveD1PrimaryLocationHint(binding, HOUR),
      resolveD1PrimaryLocationHint(binding, HOUR),
    ]);
    expect(results).toEqual(['wnam', 'wnam', 'wnam']);
    expect(await resolveD1PrimaryLocationHint(binding, HOUR)).toBe('wnam');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('looks again once the TTL has passed, so a moved primary is followed', async () => {
    let region = 'WNAM';
    const { binding, run } = fakeD1(() => ({ served_by_region: region, served_by_primary: true }));
    tracked(binding);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await resolveD1PrimaryLocationHint(binding, HOUR)).toBe('wnam');
    region = 'ENAM';
    now.mockReturnValue(1_000_000 + HOUR - 1);
    expect(await resolveD1PrimaryLocationHint(binding, HOUR)).toBe('wnam');
    now.mockReturnValue(1_000_000 + HOUR);
    expect(await resolveD1PrimaryLocationHint(binding, HOUR)).toBe('enam');
    expect(run).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it('fails open to no hint on a failed lookup and does not cache the failure', async () => {
    let fail = true;
    const run = vi.fn(async () => {
      if (fail) throw new Error('D1_ERROR: network connection lost');
      return { success: true, results: [], meta: { served_by_region: 'WNAM', served_by_primary: true } };
    });
    const binding = tracked({ prepare: vi.fn(() => ({ run })) } as unknown as D1Database);
    expect(await resolveD1PrimaryLocationHint(binding, HOUR)).toBeNull();
    fail = false;
    expect(await resolveD1PrimaryLocationHint(binding, HOUR)).toBe('wnam');
    expect(run).toHaveBeenCalledTimes(2);
  });
});
