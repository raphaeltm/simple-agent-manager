/**
 * Limits on the turns SAM continues by itself after a restart of a VM agent cut them off
 * (`agent-restart-report.ts`). Separate from the service so the admin settings registry can import
 * the defaults without its dependencies.
 */

/**
 * A restart nobody asked for may come from the work itself, which would then bring the agent down
 * again each time SAM continues it. Three tries within an hour ride out an ordinary run of restarts.
 */
export const DEFAULT_RESTART_CONTINUATION_LIMIT = 3;
export const DEFAULT_RESTART_CONTINUATION_WINDOW_MINUTES = 60;

export type AgentRestartSettingName =
  'chat.restartContinuationLimit' | 'chat.restartContinuationWindowMinutes';
