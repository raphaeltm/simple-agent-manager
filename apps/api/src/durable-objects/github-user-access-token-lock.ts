import { GitHubOAuthRateLimitError } from '@simple-agent-manager/repo-hosting';

import { resolveAdminSettingDetailsMany } from '../services/admin-settings';
import { getBetterAuthAccessTokenForProvider } from '../services/better-auth-access-token';
import { type TokenLockPayload, UserAccessTokenLock } from './user-access-token-lock';
import { DEFAULT_GITHUB_REFRESH_RATE_LIMIT_COOLDOWN_MS } from './user-access-token-lock-config';

const RETRY_AT_KEY = 'github-refresh-retry-at';

/**
 * Per-user mutex around BetterAuth GitHub access-token lookup/refresh.
 *
 * GitHub refresh tokens are single-use, so SAM must serialize the whole
 * read → refresh → persist cycle per user. See `UserAccessTokenLock` for the
 * shared lock implementation.
 */
export class GitHubUserAccessTokenLock extends UserAccessTokenLock {
  protected readonly providerId = 'github';
  private retryAt = 0;

  protected override async lookupAccessToken(payload: TokenLockPayload) {
    let cooldownHit = false;
    try {
      return await getBetterAuthAccessTokenForProvider(
        this.env,
        payload.headers ? new Headers(payload.headers) : undefined,
        payload.userId,
        'github',
        {
          beforeGitHubRefresh: async () => {
            // This runs inside the existing mutex, and only for an actual refresh. A fresh
            // token (including a reconnected account) still reaches live authorization.
            const stored = await this.ctx.storage.get<unknown>(RETRY_AT_KEY);
            const retryAt = Math.max(
              this.retryAt,
              typeof stored === 'number' && Number.isSafeInteger(stored) ? stored : 0
            );
            if (retryAt > Date.now()) {
              cooldownHit = true;
              throw new GitHubOAuthRateLimitError(retryAt);
            }
          },
        }
      );
    } catch (error) {
      if (!(error instanceof GitHubOAuthRateLimitError) || cooldownHit) throw error;
      let retryAt = error.retryAt;
      if (retryAt === undefined) {
        let cooldownMs = DEFAULT_GITHUB_REFRESH_RATE_LIMIT_COOLDOWN_MS;
        try {
          const [fallback] = await resolveAdminSettingDetailsMany(this.env, [
            'performance.githubRefreshRateLimitCooldownMs',
          ]);
          if (fallback) cooldownMs = Number(fallback.value);
        } catch {
          // A settings outage cannot erase a known429 or permit queued refresh attempts.
        }
        retryAt = Date.now() + cooldownMs;
      }
      // Never shorten a valid provider prohibition. No timer/queue is held until this
      // timestamp; a fresh token bypasses the refresh hook even during a long cooldown.
      // Keep local protection if persistence fails, so queued calls cannot amplify429s.
      this.retryAt = retryAt;
      // Persist before releasing the mutex: another queued caller or a new DO incarnation
      // must not replay the same rate-limited refresh. This stores no credential/cache.
      await this.ctx.storage.put(RETRY_AT_KEY, retryAt);
      throw new GitHubOAuthRateLimitError(retryAt);
    }
  }
}
