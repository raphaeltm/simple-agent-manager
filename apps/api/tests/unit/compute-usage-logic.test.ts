/**
 * Unit tests for compute usage pure logic functions.
 *
 * Tests getCurrentPeriodBounds and the vCPU-hours calculation logic
 * without requiring D1 bindings — these are behavioral tests that
 * verify the actual calculation results.
 */
import { describe, expect, it } from 'vitest';

import { getCurrentPeriodBounds } from '../../src/services/compute-usage';
import { calculateNodeUsageTotalsForRows } from '../../src/services/node-usage';

describe('getCurrentPeriodBounds', () => {
  it('returns start at the first day of the current month at midnight UTC', () => {
    const { start } = getCurrentPeriodBounds();
    const date = new Date(start);
    expect(date.getUTCDate()).toBe(1);
    expect(date.getUTCHours()).toBe(0);
    expect(date.getUTCMinutes()).toBe(0);
    expect(date.getUTCSeconds()).toBe(0);
  });

  it('returns end at the last day of the current month at 23:59:59 UTC', () => {
    const { end } = getCurrentPeriodBounds();
    const date = new Date(end);
    expect(date.getUTCHours()).toBe(23);
    expect(date.getUTCMinutes()).toBe(59);
    expect(date.getUTCSeconds()).toBe(59);
  });

  it('start and end are in the same month', () => {
    const { start, end } = getCurrentPeriodBounds();
    const startDate = new Date(start);
    const endDate = new Date(end);
    expect(startDate.getUTCMonth()).toBe(endDate.getUTCMonth());
    expect(startDate.getUTCFullYear()).toBe(endDate.getUTCFullYear());
  });

  it('returns valid ISO strings', () => {
    const { start, end } = getCurrentPeriodBounds();
    expect(new Date(start).toISOString()).toBe(start);
    expect(new Date(end).toISOString()).toBe(end);
  });

  it('end date is the last day of the month (not first of next)', () => {
    const { end } = getCurrentPeriodBounds();
    const endDate = new Date(end);
    const nextDay = new Date(endDate);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    // Next day should be in the next month
    expect(nextDay.getUTCMonth()).not.toBe(endDate.getUTCMonth());
  });
});

describe('node vCPU-hours billed within one day', () => {
  const hour = (offset: number) => new Date(Date.UTC(2026, 3, 10, offset));
  const totals = (nodes: [number, number | null, number][]) =>
    calculateNodeUsageTotalsForRows(
      nodes.map(([start, end, cpus]) => ({
        vmSize: 'small',
        cloudProvider: 'hetzner',
        nodeClass: 'managed',
        credentialSource: 'platform',
        status: end === null ? 'running' : 'destroyed',
        createdAt: hour(start).toISOString(),
        updatedAt: hour(end ?? start).toISOString(),
        observedProviderInstanceVcpuCount: cpus,
      })),
      hour(0),
      hour(24),
      hour(12)
    ).totalVcpuHours;

  it.each([
    ['within the day', 2, 4, 8],
    ['starts before the day', -8, 2, 8],
    ['ends after the day', 23, 28, 4],
    ['entirely before', -10, -5, 0],
    ['entirely after', 25, 30, 0],
    ['still running at noon', 10, null, 8],
    ['zero duration', 2, 2, 0],
    ['spans the entire day', -5, 26, 96],
  ] as const)('%s', (_, start, end, expected) => {
    expect(totals([[start, end, 4]])).toBe(expected);
  });

  it('counts simultaneous nodes independently', () => {
    expect(
      totals([
        [0, 1, 4],
        [0, 1, 2],
      ])
    ).toBe(6);
  });
  it('returns zero for no nodes', () => {
    expect(totals([])).toBe(0);
  });
});
