/**
 * Limits for saves kept after a failed restore (`session-kept-saves.ts`). Separate from the
 * service so the admin settings registry can import the defaults without its dependencies.
 */

/**
 * Seven days, the same as a chat's own save (`DEFAULT_SESSION_SNAPSHOT_TTL_DAYS`). A kept save is
 * reached through its chat, and a sleeping chat stops being wakeable when its own save expires. The
 * failed wake comes before the next sleep, so at this default a chat outlives its kept saves.
 */
export const DEFAULT_KEPT_SAVE_DAYS = 7;

/**
 * Most saves one chat keeps. A save is at most `SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES` (256 MiB), so
 * the default bounds a chat at 2.5 GiB for seven days.
 */
export const DEFAULT_KEPT_SAVES_PER_CHAT = 10;

export type KeptSaveSettingName = 'chat.keptSaveDays' | 'chat.keptSavesPerChat';
