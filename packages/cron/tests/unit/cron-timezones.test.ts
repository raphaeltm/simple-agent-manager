import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  cronToNextFire,
  DEFAULT_CRON_MAX_SEARCH_STEPS,
  validateCronExpression,
} from '../../src/cron-utils';

afterEach(() => vi.restoreAllMocks());

// Fail synchronously on excess work, even with the original million-step loop.
function countWork(limit: number) {
  const original = Intl.DateTimeFormat.prototype.formatToParts;
  let calls = 0;
  vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(function (
    this: Intl.DateTimeFormat,
    date?: Date | number
  ) {
    calls++;
    if (calls > limit) throw new Error(`Timezone work exceeded ${limit} calls`);
    return original.call(this, date);
  });
  return () => calls;
}

const zones = [
  ['UTC', '09:00'],
  ['America/New_York', '14:00'],
  ['America/Los_Angeles', '17:00'],
  ['America/St_Johns', '12:30'],
  ['Europe/London', '09:00'],
  ['Europe/Berlin', '08:00'],
  ['Asia/Kolkata', '03:30'],
  ['Asia/Kathmandu', '03:15'],
  ['Australia/Sydney', '22:00'],
  ['Australia/Lord_Howe', '22:00'],
  ['Pacific/Auckland', '20:00'],
  ['Pacific/Kiritimati', '19:00'],
] as const;

describe.each(zones)('%s restricted calendar schedules', (zone, utcTime) => {
  const positiveDateRollover = ['Australia/', 'Pacific/'].some((p) => zone.startsWith(p));
  it.each([
    ['yearly', '0 9 1 1 *', positiveDateRollover ? '2026-12-31' : '2027-01-01'],
    ['monthly', '0 9 1 * *', positiveDateRollover ? '2026-11-30' : '2026-12-01'],
    ['day 31', '0 9 31 * *', positiveDateRollover ? '2026-12-30' : '2026-12-31'],
  ])('%s resolves exactly with bounded timezone work', (_label, expression, date) => {
    const calls = countWork(256);
    expect(cronToNextFire(expression, zone, new Date('2026-11-16T19:00:00Z'))).toBe(
      `${date}T${utcTime}:00.000Z`
    );
    expect(calls()).toBeLessThanOrEqual(256);
  });
});

describe('timezone transitions and search bounds', () => {
  it.each([
    {
      label: 'NY spring gap',
      cron: '30 2 * * *',
      zone: 'America/New_York',
      after: '2026-03-08T06:59:00Z',
      expected: '2026-03-09T06:30:00Z',
    },
    {
      label: 'NY second folded occurrence',
      cron: '30 1 * * *',
      zone: 'America/New_York',
      after: '2026-11-01T05:31:00Z',
      expected: '2026-11-01T06:30:00Z',
    },
    {
      label: 'NY folded hourly wrap',
      cron: '*/15 1 * * *',
      zone: 'America/New_York',
      after: '2026-11-01T05:46:00Z',
      expected: '2026-11-01T06:00:00Z',
    },
    {
      label: 'Lord Howe half-hour gap',
      cron: '15,30 2 * * *',
      zone: 'Australia/Lord_Howe',
      after: '2026-10-03T15:29:00Z',
      expected: '2026-10-03T15:30:00Z',
    },
    {
      label: 'Lord Howe second folded occurrence',
      cron: '45 1 * * *',
      zone: 'Australia/Lord_Howe',
      after: '2026-04-04T14:46:00Z',
      expected: '2026-04-04T15:15:00Z',
    },
    {
      label: 'Auckland southern spring gap',
      cron: '30 2 * * *',
      zone: 'Pacific/Auckland',
      after: '2026-09-26T13:59:00Z',
      expected: '2026-09-27T13:30:00Z',
    },
    {
      label: 'Santiago midnight gap',
      cron: '0 0 * * *',
      zone: 'America/Santiago',
      after: '2026-09-06T03:59:00Z',
      expected: '2026-09-07T03:00:00Z',
    },
    {
      label: 'Apia skipped date',
      cron: '0 9 * * *',
      zone: 'Pacific/Apia',
      after: '2011-12-29T20:00:00Z',
      expected: '2011-12-30T19:00:00Z',
    },
    {
      label: 'leap day',
      cron: '0 9 29 2 *',
      zone: 'America/New_York',
      after: '2026-11-16T19:00:00Z',
      expected: '2028-02-29T14:00:00Z',
    },
    {
      label: 'DOM and DOW OR control',
      cron: '0 9 31 2 1',
      zone: 'America/New_York',
      after: '2026-11-16T19:00:00Z',
      expected: '2027-02-01T14:00:00Z',
    },
  ])('$label', ({ cron, zone, after, expected }) => {
    const calls = countWork(10_000);
    expect(cronToNextFire(cron, zone, new Date(after))).toBe(new Date(expected).toISOString());
    expect(calls()).toBeLessThanOrEqual(10_000);
  });

  it.each(['0 9 31 2 *', '0 0 31 4,6,9,11 *', '* * 30 2 *'])(
    'rejects impossible %s before timezone work',
    (cron) => {
      const calls = countWork(0);
      expect(() =>
        cronToNextFire(cron, 'America/New_York', new Date('2026-11-16T19:00:00Z'))
      ).toThrow(/impossible/i);
      expect(validateCronExpression(cron).valid).toBe(false);
      expect(calls()).toBe(0);
    }
  );

  it('bounds a full horizon with leap day beyond two years', () => {
    const calls = countWork(DEFAULT_CRON_MAX_SEARCH_STEPS * 6);
    expect(() =>
      cronToNextFire('* * 29 2 *', 'America/New_York', new Date('2097-03-01T00:00:00Z'))
    ).toThrow('within 2 years');
    expect(calls()).toBeLessThanOrEqual(DEFAULT_CRON_MAX_SEARCH_STEPS * 6);
  });

  it('enforces work separately from the calendar horizon', () => {
    const calls = countWork(12);
    expect(() =>
      cronToNextFire('0 9 1 1 *', 'America/New_York', new Date('2026-11-16T19:00:00Z'), {
        maxSearchSteps: 1,
      })
    ).toThrow('work limit of 1 steps');
    expect(calls()).toBeGreaterThan(0);
    expect(calls()).toBeLessThanOrEqual(6);
  });

  it.each([0, -1, 1.5, Infinity, NaN])('rejects invalid work limit %s', (maxSearchSteps) => {
    expect(() => cronToNextFire('0 9 * * *', 'UTC', new Date(), { maxSearchSteps })).toThrow(
      'positive safe integer'
    );
  });

  it('rejects an invalid start date', () => {
    expect(() => cronToNextFire('0 9 * * *', 'UTC', new Date(NaN))).toThrow(
      'Invalid cron search start'
    );
  });
});
