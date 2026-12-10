/**
 * GitHub OAuth user-token refresh, used when a stored user access token expires.
 * Re-exported from `../auth` for existing callers.
 */
import { AppError, createModuleLogger } from '@simple-agent-manager/worker-core';
import * as v from 'valibot';

import type { Env } from './env';
import { repoHostingPorts } from './ports';

const log = createModuleLogger('auth');

const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';

/** A rejected refresh, with only validated scheduling metadata (never a provider body). */
export class GitHubOAuthRateLimitError extends AppError {
  constructor(public readonly retryAt?: number) {
    super(
      503,
      'GITHUB_RATE_LIMITED',
      'GitHub authorization is rate limited. Please try again later.',
      retryAt === undefined
        ? undefined
        : { retryAfterSeconds: Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)) }
    );
  }
}

function refreshRetryAt(headers: Headers): number | undefined {
  const now = Date.now();
  const hint = headers.get('retry-after');
  if (hint !== null) {
    const seconds = /^\d+$/.test(hint.trim()) ? Number(hint) : Number.NaN;
    const at = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(hint);
    if (Number.isSafeInteger(at) && at > now) return at;
  }
  const reset = headers.get('x-ratelimit-reset');
  if (headers.get('x-ratelimit-remaining') === '0' && reset && /^\d+$/.test(reset)) {
    const at = Number(reset) * 1000;
    if (Number.isSafeInteger(at) && at > now) return at;
  }
  return undefined;
}

const githubRefreshTokenSuccessSchema = v.object({
  access_token: v.string(),
  refresh_token: v.optional(v.string()),
  expires_in: v.optional(v.number()),
  refresh_token_expires_in: v.optional(v.number()),
  scope: v.optional(v.string()),
  token_type: v.optional(v.string()),
  id_token: v.optional(v.string()),
});

const githubRefreshTokenErrorSchema = v.object({
  error: v.string(),
  error_description: v.optional(v.string()),
});

function expiresAtFromSeconds(seconds: number | undefined): Date | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) {
    return undefined;
  }
  return new Date(Date.now() + seconds * 1000);
}

function githubRefreshHttpError(status: number): AppError {
  const unavailable = status >= 500 || status === 429;
  return new AppError(
    unavailable ? 503 : 401,
    unavailable ? 'GITHUB_UNAVAILABLE' : 'GITHUB_REAUTH_REQUIRED',
    unavailable
      ? 'GitHub is temporarily unavailable. Please try again later.'
      : 'Your GitHub authorization needs to be renewed. Sign out and back in.'
  );
}

export async function refreshGitHubAccessToken(env: Env, refreshToken: string) {
  const githubOAuth = await repoHostingPorts().platformConfig.githubOAuth(env);
  if (!githubOAuth) {
    throw new Error('GitHub OAuth is not configured');
  }

  const requestBody = new URLSearchParams();
  requestBody.set('client_id', githubOAuth.clientId);
  requestBody.set('client_secret', githubOAuth.clientSecret);
  requestBody.set('grant_type', 'refresh_token');
  requestBody.set('refresh_token', refreshToken);

  const response = await fetch(GITHUB_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'SAM-Auth',
    },
    body: requestBody,
  });

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    log.warn('github_oauth_refresh_failed', { status: response.status });
    if (response.status === 429)
      throw new GitHubOAuthRateLimitError(refreshRetryAt(response.headers));
    throw githubRefreshHttpError(response.status);
  }

  const errorResult = v.safeParse(githubRefreshTokenErrorSchema, body);
  if (errorResult.success) {
    log.warn('github_oauth_refresh_error_body', {
      status: response.status,
      error: errorResult.output.error,
    });
    const invalid = ['bad_refresh_token', 'invalid_grant', 'expired_token'].includes(
      errorResult.output.error
    );
    throw new AppError(
      invalid ? 401 : 503,
      invalid ? 'GITHUB_REAUTH_REQUIRED' : 'GITHUB_UNAVAILABLE',
      invalid
        ? 'Your GitHub authorization needs to be renewed. Sign out and back in.'
        : 'GitHub authorization could not be checked. Please try again later.'
    );
  }

  const data = v.parse(githubRefreshTokenSuccessSchema, body);
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    accessTokenExpiresAt: expiresAtFromSeconds(data.expires_in),
    refreshTokenExpiresAt: expiresAtFromSeconds(data.refresh_token_expires_in),
    scopes: data.scope ? data.scope.split(/[,\s]+/).filter(Boolean) : [],
    tokenType: data.token_type,
    idToken: data.id_token,
    raw: data,
  };
}
