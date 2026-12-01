import type { CronValidationResult } from '@simple-agent-manager/shared';
import { DEFAULT_CRON_MIN_INTERVAL_MINUTES } from '@simple-agent-manager/shared';

import { DAY_NAMES, DOW_NAMES, parseCron, type ParsedCron, valueAt } from './cron-parser';

/**
 * Estimate the minimum interval in minutes between consecutive fires.
 * For complex expressions this is an approximation — it checks consecutive
 * minute values within the same hour first, then across hours.
 */
function estimateMinIntervalMinutes(parsed: ParsedCron): number {
  // If both dayOfMonth and dayOfWeek are restricted, schedule is very sparse
  const domRestricted = parsed.dayOfMonth.values.length < 31;
  const dowRestricted = parsed.dayOfWeek.values.length < 7;

  // Monthly or weekly schedules are always >= 15 min apart
  if (domRestricted || dowRestricted) {
    if (parsed.hour.values.length <= 2 && parsed.minute.values.length <= 4) {
      // Even with restricted days, if it fires many times per hour we should check
      // but typically restricted days means sparse schedules
      const minuteGaps = getMinGap(parsed.minute.values, 60);
      const hourGaps = getMinGap(parsed.hour.values, 24);
      if (parsed.minute.values.length > 1) return minuteGaps;
      return hourGaps * 60 + minuteGaps;
    }
    return 60; // at most once per hour per day
  }

  // For unrestricted day schedules, check minute-level frequency
  if (parsed.hour.values.length === 24) {
    // Fires every hour — minimum gap is between consecutive minutes
    return getMinGap(parsed.minute.values, 60);
  }

  if (parsed.minute.values.length > 1 && parsed.hour.values.length >= 1) {
    return getMinGap(parsed.minute.values, 60);
  }

  // Different hours: compute gap between last minute of hour N and first minute of hour N+1
  const hourGap = getMinGap(parsed.hour.values, 24);
  return hourGap * 60;
}

/** Get the minimum gap between consecutive sorted values, wrapping around `wrap`. */
function getMinGap(values: number[], wrap: number): number {
  if (values.length <= 1) return wrap;
  let minGap = wrap;
  for (let i = 1; i < values.length; i++) {
    minGap = Math.min(
      minGap,
      valueAt(values, i, 'cron values') - valueAt(values, i - 1, 'cron values')
    );
  }
  // Wrap-around gap
  minGap = Math.min(
    minGap,
    valueAt(values, 0, 'cron values') + wrap - valueAt(values, values.length - 1, 'cron values')
  );
  return minGap;
}

// =============================================================================
// Timezone-aware next-fire computation
// =============================================================================

/**
 * Get date components in a specific timezone using Intl.DateTimeFormat.
 * Available in Cloudflare Workers runtime.
 */
function getDatePartsInTimezone(
  date: Date,
  formatter: Intl.DateTimeFormat
): { year: number; month: number; day: number; hour: number; minute: number; weekday: number } {
  const parts = formatter.formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';

  const weekdayStr = get('weekday').toLowerCase();
  const weekday = DOW_NAMES[weekdayStr.slice(0, 3)] ?? date.getUTCDay();

  // Intl hour12:false returns "24" for midnight in some implementations
  let hour = parseInt(get('hour'), 10);
  if (hour === 24) hour = 0;

  return {
    year: parseInt(get('year'), 10),
    month: parseInt(get('month'), 10),
    day: parseInt(get('day'), 10),
    hour,
    minute: parseInt(get('minute'), 10),
    weekday,
  };
}

type DateParts = ReturnType<typeof getDatePartsInTimezone>;

function localTimestamp(parts: DateParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// Separate from the calendar horizon: a bad jump must never consume a million
// Intl calls. The default covers two years of daily jumps plus transition scans.
export const DEFAULT_CRON_MAX_SEARCH_STEPS = 4096;

/** Find the next value >= target in sorted values, or the first value (wrapping). */
function nextValue(values: number[], target: number): { value: number; wrapped: boolean } {
  for (const v of values) {
    if (v >= target) return { value: v, wrapped: false };
  }
  return { value: valueAt(values, 0, 'cron field values'), wrapped: true };
}

/**
 * Compute the next fire time for a cron expression in a specific timezone.
 * Returns an ISO 8601 string.
 *
 * @param expression - Standard 5-field cron expression
 * @param timezone - IANA timezone string (e.g., "America/New_York")
 * @param after - Start searching after this date (default: now)
 */
export function cronToNextFire(
  expression: string,
  timezone: string,
  after?: Date,
  options: { maxSearchSteps?: number } = {}
): string {
  const parsed = parseCron(expression);
  const maxSteps = options.maxSearchSteps ?? DEFAULT_CRON_MAX_SEARCH_STEPS;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    throw new Error('maxSearchSteps must be a positive safe integer');
  }
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', weekday: 'short', hour12: false,
  });
  // Start 1 minute after `after` to avoid matching the current minute
  const start = after ?? new Date();
  if (!Number.isFinite(start.getTime())) throw new Error('Invalid cron search start date');
  let candidate = new Date(start.getTime() + MINUTE_MS);
  // Zero out seconds/ms
  candidate.setUTCSeconds(0, 0);

  const end = new Date(start);
  end.setUTCFullYear(end.getUTCFullYear() + 2);

  // A step pays for at most six formatToParts calls (match, transition check,
  // and a conversion's four probes), independent of how far a jump travels.
  const buildDate = (year: number, month: number, day: number, hour: number, minute: number) => {
    const next = buildDateInTimezone(year, month, day, hour, minute, formatter);
    return new Date(Math.max(candidate.getTime() + MINUTE_MS, next.getTime()));
  };
  let transitionCheckUntil = 0;
  let transitionAhead = false;

  for (let i = 0; i < maxSteps; i++) {
    if (candidate > end) throw new Error('Could not find next fire time within 2 years');
    const p = getDatePartsInTimezone(candidate, formatter);

    // Check month
    if (!parsed.month.values.includes(p.month)) {
      // Advance to next valid month
      const nm = nextValue(parsed.month.values, p.month + 1);
      if (nm.wrapped) {
        candidate = buildDate(p.year + 1, nm.value, 1, 0, 0);
      } else {
        candidate = buildDate(p.year, nm.value, 1, 0, 0);
      }
      continue;
    }

    // Check day (dayOfMonth AND dayOfWeek)
    const domMatch = parsed.dayOfMonth.values.includes(p.day);
    const dowMatch = parsed.dayOfWeek.values.includes(p.weekday);
    // Standard cron behavior: if both dom and dow are restricted (not *), match either
    const domIsWild = parsed.dayOfMonth.values.length === 31;
    const dowIsWild = parsed.dayOfWeek.values.length === 7;
    let dayMatch: boolean;
    if (domIsWild && dowIsWild) {
      dayMatch = true;
    } else if (domIsWild) {
      dayMatch = dowMatch;
    } else if (dowIsWild) {
      dayMatch = domMatch;
    } else {
      // Both restricted: OR logic (standard cron behavior)
      dayMatch = domMatch || dowMatch;
    }

    if (!dayMatch) {
      // Advance to next day
      candidate = buildDate(p.year, p.month, p.day + 1, 0, 0);
      continue;
    }

    // Local hour/minute jumps can skip the second occurrence of a folded hour
    // or cycle on a nonexistent spring time. Traverse UTC minutes whenever the
    // next day has a different offset; calendar exclusions can still jump.
    if (candidate.getTime() >= transitionCheckUntil) {
      const tomorrow = new Date(candidate.getTime() + DAY_MS);
      const tomorrowParts = getDatePartsInTimezone(tomorrow, formatter);
      transitionAhead = localTimestamp(tomorrowParts) - tomorrow.getTime() !==
        localTimestamp(p) - candidate.getTime();
      // Cache only positive checks: a later hour jump can extend beyond the
      // previously checked window even before the candidate reaches its end.
      transitionCheckUntil = transitionAhead ? tomorrow.getTime() : 0;
    }
    if (transitionAhead &&
      (!parsed.hour.values.includes(p.hour) || !parsed.minute.values.includes(p.minute))) {
      candidate = new Date(candidate.getTime() + MINUTE_MS);
      continue;
    }

    // Check hour
    if (!parsed.hour.values.includes(p.hour)) {
      const nh = nextValue(parsed.hour.values, p.hour + 1);
      const firstMinute = valueAt(parsed.minute.values, 0, 'minute field values');
      if (nh.wrapped) {
        candidate = buildDate(
          p.year,
          p.month,
          p.day + 1,
          nh.value,
          firstMinute
        );
      } else {
        candidate = buildDate(p.year, p.month, p.day, nh.value, firstMinute);
      }
      continue;
    }

    // Check minute
    if (!parsed.minute.values.includes(p.minute)) {
      const nm = nextValue(parsed.minute.values, p.minute + 1);
      if (nm.wrapped) {
        // Advance to next valid hour
        const nh = nextValue(parsed.hour.values, p.hour + 1);
        if (nh.wrapped) {
          candidate = buildDate(p.year, p.month, p.day + 1, nh.value, nm.value);
        } else {
          candidate = buildDate(p.year, p.month, p.day, nh.value, nm.value);
        }
      } else {
        candidate = buildDate(p.year, p.month, p.day, p.hour, nm.value);
      }
      continue;
    }

    // All fields match
    return candidate.toISOString();
  }

  throw new Error(`Cron search exceeded work limit of ${maxSteps} steps`);
}

/**
 * Build a Date object from timezone-local components.
 * Uses Intl to resolve the correct UTC offset for the given timezone and local time.
 */
function buildDateInTimezone(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  formatter: Intl.DateTimeFormat
): Date {
  // Full timestamps handle month/year rollover and day overflow. Probe offsets
  // on both sides so a midnight transition cannot send a calendar jump backwards.
  const wanted = Date.UTC(year, month - 1, day, hour, minute);
  const candidates = [-DAY_MS, 0, DAY_MS].map(delta => {
    const probe = new Date(wanted + delta);
    const offset = localTimestamp(getDatePartsInTimezone(probe, formatter)) - probe.getTime();
    return wanted - offset;
  });
  // Prefer the earlier instant in a fold; in a gap choose the instant after it.
  const earliest = new Date(Math.min(...candidates));
  return localTimestamp(getDatePartsInTimezone(earliest, formatter)) === wanted
    ? earliest
    : new Date(Math.max(...candidates));
}

// =============================================================================
// Validation
// =============================================================================

/**
 * Validate a 5-field cron expression.
 * Rejects expressions that would fire more frequently than the minimum interval.
 *
 * @param expression - The cron expression to validate
 * @param minIntervalMinutes - Minimum allowed interval (default: CRON_MIN_INTERVAL_MINUTES)
 */
export function validateCronExpression(
  expression: string,
  minIntervalMinutes: number = DEFAULT_CRON_MIN_INTERVAL_MINUTES
): CronValidationResult {
  try {
    const parsed = parseCron(expression);
    const interval = estimateMinIntervalMinutes(parsed);

    if (interval < minIntervalMinutes) {
      return {
        valid: false,
        error: `Schedule fires too frequently (every ~${interval} minutes). Minimum interval is ${minIntervalMinutes} minutes.`,
      };
    }

    const humanReadable = buildHumanReadable(parsed);
    return { valid: true, humanReadable };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'Invalid cron expression',
    };
  }
}

// =============================================================================
// Human-readable description
// =============================================================================

/**
 * Convert a cron expression to a human-readable description.
 *
 * @param expression - Standard 5-field cron expression
 * @param timezone - IANA timezone for display (default: "UTC")
 */
export function cronToHumanReadable(expression: string, timezone: string = 'UTC'): string {
  try {
    const parsed = parseCron(expression);
    const desc = buildHumanReadable(parsed);
    if (timezone !== 'UTC') {
      return `${desc} (${timezone})`;
    }
    return desc;
  } catch {
    return expression; // fallback to raw expression
  }
}

function buildHumanReadable(parsed: ParsedCron): string {
  const parts: string[] = [];

  // Time description
  const minutes = parsed.minute.values;
  const hours = parsed.hour.values;

  if (minutes.length === 1 && hours.length === 1) {
    // Length checks above guarantee these indices exist.
    const hour = valueAt(hours, 0, 'hours');
    const minute = valueAt(minutes, 0, 'minutes');
    parts.push(`At ${formatTime(hour, minute)}`);
  } else if (minutes.length === 1 && hours.length === 24) {
    parts.push(`Every hour at minute ${valueAt(minutes, 0, 'minutes')}`);
  } else if (hours.length === 1) {
    const hour = valueAt(hours, 0, 'hours');
    if (isStep(minutes, 0, 59)) {
      const firstMinute = valueAt(minutes, 0, 'minutes');
      const secondMinute = valueAt(minutes, 1, 'minutes');
      const step = secondMinute - firstMinute;
      parts.push(`Every ${step} minutes during hour ${formatHour(hour)}`);
    } else {
      parts.push(`At ${minutes.map((m) => formatTime(hour, m)).join(', ')}`);
    }
  } else if (hours.length === 24 && minutes.length > 1) {
    if (isStep(minutes, 0, 59)) {
      const firstMinute = valueAt(minutes, 0, 'minutes');
      const secondMinute = valueAt(minutes, 1, 'minutes');
      const step = secondMinute - firstMinute;
      parts.push(`Every ${step} minutes`);
    } else {
      parts.push(`At minutes ${minutes.join(', ')} of every hour`);
    }
  } else {
    parts.push(`At ${minutes.join(',')} minutes past hours ${hours.join(',')}`);
  }

  // Day description
  const domIsWild = parsed.dayOfMonth.values.length === 31;
  const dowIsWild = parsed.dayOfWeek.values.length === 7;
  const monthIsWild = parsed.month.values.length === 12;

  if (!dowIsWild && domIsWild) {
    const days = parsed.dayOfWeek.values.map((d) => DAY_NAMES[d]);
    if (
      days.length === 5 &&
      !parsed.dayOfWeek.values.includes(0) &&
      !parsed.dayOfWeek.values.includes(6)
    ) {
      parts.push('on weekdays');
    } else if (
      days.length === 2 &&
      parsed.dayOfWeek.values.includes(0) &&
      parsed.dayOfWeek.values.includes(6)
    ) {
      parts.push('on weekends');
    } else {
      parts.push(`on ${days.join(', ')}`);
    }
  } else if (!domIsWild && dowIsWild) {
    parts.push(`on day ${parsed.dayOfMonth.values.join(', ')} of the month`);
  } else if (!domIsWild && !dowIsWild) {
    const days = parsed.dayOfWeek.values.map((d) => DAY_NAMES[d]);
    parts.push(`on day ${parsed.dayOfMonth.values.join(', ')} or ${days.join(', ')}`);
  }

  if (!monthIsWild) {
    const monthNames = [
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ];
    const months = parsed.month.values.map((m) => monthNames[m - 1]);
    parts.push(`in ${months.join(', ')}`);
  }

  return parts.join(' ');
}

function formatTime(hour: number, minute: number): string {
  const h = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour;
  const ampm = hour < 12 ? 'AM' : 'PM';
  return `${h}:${String(minute).padStart(2, '0')} ${ampm}`;
}

function formatHour(hour: number): string {
  const h = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour;
  const ampm = hour < 12 ? 'AM' : 'PM';
  return `${h} ${ampm}`;
}

/** Check if values form a regular step sequence. */
function isStep(values: number[], min: number, max: number): boolean {
  if (values.length < 2) return false;
  const first = valueAt(values, 0, 'values');
  const second = valueAt(values, 1, 'values');
  const step = second - first;
  if (step < 1) return false;
  for (let i = 2; i < values.length; i++) {
    if (valueAt(values, i, 'values') - valueAt(values, i - 1, 'values') !== step) return false;
  }
  // Verify it covers the full range
  return first === min && valueAt(values, values.length - 1, 'values') <= max;
}
