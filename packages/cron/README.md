# Cron schedules

`cronToNextFire(expression, timezone, after?, options?)` returns the next matching UTC
minute strictly after `after` (default: now). It uses five-field cron syntax and IANA
timezones. Restricted day-of-month and weekday fields match with OR semantics.

Calendar jumps use complete local date timestamps, including month/year rollover.
Nonexistent times during a daylight-saving gap are skipped; repeated times during a
fold can fire at both UTC instants. Near an offset transition the search traverses UTC
minutes so a local jump cannot skip a matching repeated time.

The calendar horizon is two years after `after`. A separate work budget defaults to
`DEFAULT_CRON_MAX_SEARCH_STEPS` (4096) and can be overridden with
`{ maxSearchSteps: number }`. Each step makes at most six `Intl.formatToParts` calls,
using one formatter per search: at most 24,576 timezone conversions at the default
limit, rather than a million formatter constructions. Exceeding either bound throws;
no partial result is returned. Impossible month/day combinations (such as February
31 with an unrestricted weekday) are rejected during parsing before timezone work,
including by `validateCronExpression`. February 29 remains valid but can fall outside
the two-year search horizon.

Parsing lives in `src/cron-parser.ts`; the matcher and public helpers remain in
`src/cron-utils.ts`.

This package has no environment or runtime I/O. Callers that need a different work
budget pass options explicitly.
