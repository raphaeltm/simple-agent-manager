export const DEFAULT_PROJECT_EVENT_SCHEDULE_MAX_SCHEDULES = 128;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_MAX_WATCHES = 64;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_PROMPT_MAX_BYTES = 32_768;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_MAX_HORIZON_MS = 30 * 24 * 60 * 60_000;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_LATE_GRACE_MS = 24 * 60 * 60_000;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_DELIVERY_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_SWEEP_BATCH_SIZE = 20;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_CLAIM_LEASE_MS = 60_000;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_RETRY_BASE_MS = 30_000;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_MAX_ATTEMPTS = 8;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_MAX_DEFERRAL_MS = 24 * 60 * 60_000;
export const DEFAULT_PROJECT_EVENT_WATCH_COOLDOWN_MIN_MS = 60_000;
/** Finite execution count controls cost without promising a monetary budget. */
export const DEFAULT_PROJECT_EVENT_WATCH_MAX_EXECUTIONS = 100;
export const DEFAULT_PROJECT_EVENT_WATCH_MAX_CONCURRENT = 3;

/**
 * The retained limits count only records created inside this window, in any state. They stop a loop
 * that creates and cancels; older records stay stored (idempotency identities) but never block a new
 * one. Records still open are bounded separately by the active limits, whatever their age.
 */
export const PROJECT_EVENT_SCHEDULE_RETAINED_WINDOW_MS = 24 * 60 * 60_000;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_MAX_RETAINED_SCHEDULES = 4096;
export const DEFAULT_PROJECT_EVENT_SCHEDULE_MAX_RETAINED_WATCHES = 256;
/** Shared with reserved task admission so accepted schedules remain executable. */
export const DEFAULT_RESERVED_TASK_PROMPT_MAX_LENGTH = 16_000;
export const DEFAULT_RESERVED_TASK_BRANCH_NAME_SEED_MAX_LENGTH = 512;
export const DEFAULT_RESERVED_TASK_SOURCE_DISPLAY_NAME_MAX_LENGTH = 512;
