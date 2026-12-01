// =============================================================================
// Lightweight 5-field Cron Parser (no external dependencies)
// Format: minute hour dayOfMonth month dayOfWeek
// Supports: numbers, ranges (1-5), steps (*/15), lists (1,3,5), wildcards (*)
// =============================================================================

interface CronField {
  /** Sorted set of valid values for this field. */
  values: number[];
}

export interface ParsedCron {
  minute: CronField;
  hour: CronField;
  dayOfMonth: CronField;
  month: CronField;
  dayOfWeek: CronField;
}

const FIELD_RANGES: Record<string, { min: number; max: number }> = {
  minute: { min: 0, max: 59 },
  hour: { min: 0, max: 23 },
  dayOfMonth: { min: 1, max: 31 },
  month: { min: 1, max: 12 },
  dayOfWeek: { min: 0, max: 6 }, // 0 = Sunday
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

export const DOW_NAMES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Read `values[index]`, throwing a descriptive error if it is absent.
 * Call sites in this file only reach `valueAt` after a length check, a
 * successful regex match, or another invariant guarantees the index is
 * populated — this converts that invariant into a diagnosable failure
 * instead of a silent `undefined` (`noUncheckedIndexedAccess` cannot see
 * those guarantees statically).
 */
export function valueAt<T>(values: readonly T[], index: number, context: string): T {
  const value = values[index];
  if (value === undefined) {
    throw new Error(`Expected a value at index ${index} (${context})`);
  }
  return value;
}

function replaceNames(field: string, fieldName: string): string {
  let result = field.toLowerCase();
  const names = fieldName === 'month' ? MONTH_NAMES : fieldName === 'dayOfWeek' ? DOW_NAMES : null;
  if (names) {
    for (const [name, value] of Object.entries(names)) {
      result = result.replaceAll(name, String(value));
    }
  }
  return result;
}

function parseField(field: string, fieldName: string): CronField {
  const range = FIELD_RANGES[fieldName];
  if (!range) {
    throw new Error(`Unknown cron field: ${fieldName}`);
  }
  const { min, max } = range;
  const resolved = replaceNames(field, fieldName);
  const values = new Set<number>();

  for (const part of resolved.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new Error(`Empty value in ${fieldName} field`);
    }

    // Handle step: */2, 1-10/3, or just a range/value
    const stepMatch = trimmed.match(/^(.+)\/(\d+)$/);
    const step = stepMatch ? parseInt(valueAt(stepMatch, 2, `step in ${fieldName} field`), 10) : 1;
    const base = stepMatch ? valueAt(stepMatch, 1, `base in ${fieldName} field`) : trimmed;

    if (step < 1) {
      throw new Error(`Invalid step value in ${fieldName}: ${trimmed}`);
    }

    if (base === '*') {
      for (let i = min; i <= max; i += step) {
        values.add(i);
      }
    } else if (base.includes('-')) {
      const rangeParts = base.split('-');
      const start = parseInt(valueAt(rangeParts, 0, `range start in ${fieldName} field`), 10);
      const end = parseInt(valueAt(rangeParts, 1, `range end in ${fieldName} field`), 10);
      if (isNaN(start) || isNaN(end) || start < min || end > max || start > end) {
        throw new Error(`Invalid range in ${fieldName}: ${base} (valid: ${min}-${max})`);
      }
      for (let i = start; i <= end; i += step) {
        values.add(i);
      }
    } else {
      const num = parseInt(base, 10);
      if (isNaN(num) || num < min || num > max) {
        throw new Error(`Invalid value in ${fieldName}: ${base} (valid: ${min}-${max})`);
      }
      values.add(num);
    }
  }

  return { values: [...values].sort((a, b) => a - b) };
}

export function parseCron(expression: string): ParsedCron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(
      `Expected 5 fields (minute hour dayOfMonth month dayOfWeek), got ${parts.length}`
    );
  }

  const parsed = {
    minute: parseField(valueAt(parts, 0, 'minute field'), 'minute'),
    hour: parseField(valueAt(parts, 1, 'hour field'), 'hour'),
    dayOfMonth: parseField(valueAt(parts, 2, 'dayOfMonth field'), 'dayOfMonth'),
    month: parseField(valueAt(parts, 3, 'month field'), 'month'),
    dayOfWeek: parseField(valueAt(parts, 4, 'dayOfWeek field'), 'dayOfWeek'),
  };

  // February can have 29 days. With a restricted weekday, cron's OR semantics
  // still allow a fire even when none of the requested month days exist.
  const monthLengths = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    parsed.dayOfWeek.values.length === 7 &&
    !parsed.month.values.some(month =>
      parsed.dayOfMonth.values.some(day => day <= valueAt(monthLengths, month - 1, 'month length'))
    )
  ) {
    throw new Error('Impossible cron schedule: no requested day exists in the requested months');
  }
  return parsed;
}

