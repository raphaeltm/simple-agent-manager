import type { SessionReadRecovery } from './services/session-lookup-recovery';

/**
 * Create BetterAuth instance with Cloudflare D1 + KV configuration.
 */
export interface CreateAuthOptions {
  /** Called only when BetterAuth needs a real GitHub refresh, after account/session validation. */
  beforeGitHubRefresh?: () => Promise<void>;
  /** Preserve refresh failure category across BetterAuth's generic token-error wrapper. */
  onGitHubRefreshError?: (error: unknown) => void;
  /**
   * Keeps work BetterAuth runs in the background alive after the response (the request's
   * `executionCtx.waitUntil`). Email sign-in codes are sent this way, so the response time does
   * not reveal whether an address gets a code. Without it, BetterAuth awaits that work inline.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
  sessionReadRecovery?: SessionReadRecovery;
}
