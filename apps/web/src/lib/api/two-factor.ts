import { ApiClientError, request } from './client';

/** API error codes (apps/api/src/services/two-factor/). */
export const SECOND_FACTOR_REQUIRED = 'SECOND_FACTOR_REQUIRED';
export const SECOND_FACTOR_STEP_UP_REQUIRED = 'SECOND_FACTOR_STEP_UP_REQUIRED';
export const SECOND_FACTOR_SETUP_REQUIRED = 'SECOND_FACTOR_SETUP_REQUIRED';

export interface PasskeySummary {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  backedUp: boolean;
}

export interface TwoFactorStatus {
  enabled: boolean;
  totp: { enabled: boolean };
  passkeys: PasskeySummary[];
  recoveryCodesRemaining: number;
  session: { method: string | null; verifiedAt: number | null; recentlyVerified: boolean };
}

export interface TwoFactorChallenge {
  pending: boolean;
  methods: { totp: boolean; passkey: boolean; recoveryCode: boolean };
}

/** WebAuthn options as JSON; handed to @simplewebauthn/browser unchanged. */
type CeremonyOptions = Record<string, unknown> & { challenge: string };

export function isStepUpRequired(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === SECOND_FACTOR_STEP_UP_REQUIRED;
}

/** The action needs a second factor, and this account has none yet. */
export function isSecondFactorSetupRequired(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === SECOND_FACTOR_SETUP_REQUIRED;
}

const post = <T>(path: string, body?: unknown) =>
  request<T>(path, {
    method: 'POST',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

// --- Verification (also used while the session waits for its second factor) -------------------

export const getTwoFactorChallenge = () => request<TwoFactorChallenge>('/api/two-factor/challenge');

export const verifyTotp = (code: string) => post('/api/two-factor/verify/totp', { code });

export const verifyRecoveryCode = (code: string) =>
  post('/api/two-factor/verify/recovery-code', { code });

/**
 * SAM asks a passkey to sign 32 random bytes. Somebody's own machine takes a longer text as approval of
 * an update (`updateChallenge` in ../machine-lock), so a prompt to sign in must never ask for one.
 */
const SIGN_IN_CHALLENGE = /^[\w-]{43}$/;

export async function verifyWithPasskey(): Promise<void> {
  const { options } = await post<{ options: CeremonyOptions }>(
    '/api/two-factor/verify/passkey/options'
  );
  if (!SIGN_IN_CHALLENGE.test(options.challenge)) {
    throw new Error(
      'SAM asked your passkey for something else than a sign-in, so it was not used.'
    );
  }
  // Loaded only when a passkey is used, so it stays out of the main bundle.
  const { startAuthentication } = await import('@simplewebauthn/browser');
  const response = await startAuthentication({
    optionsJSON: options as unknown as Parameters<typeof startAuthentication>[0]['optionsJSON'],
  });
  await post('/api/two-factor/verify/passkey', { response });
}

// --- Managing factors -------------------------------------------------------------------------

export const getTwoFactorStatus = () => request<TwoFactorStatus>('/api/two-factor');

export const startTotpSetup = () =>
  post<{ secret: string; uri: string }>('/api/two-factor/totp/setup');

export const confirmTotpSetup = (code: string) =>
  post<{ recoveryCodes: string[] | null }>('/api/two-factor/totp/confirm', { code });

export const removeTotp = () => request('/api/two-factor/totp', { method: 'DELETE' });

export async function addPasskey(name: string): Promise<{ recoveryCodes: string[] | null }> {
  const { options } = await post<{ options: CeremonyOptions }>(
    '/api/two-factor/passkeys/registration-options'
  );
  const { startRegistration } = await import('@simplewebauthn/browser');
  const response = await startRegistration({
    optionsJSON: options as unknown as Parameters<typeof startRegistration>[0]['optionsJSON'],
  });
  return post<{ recoveryCodes: string[] | null }>('/api/two-factor/passkeys', { name, response });
}

export const removePasskey = (id: string) =>
  request(`/api/two-factor/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const regenerateRecoveryCodes = () =>
  post<{ recoveryCodes: string[] }>('/api/two-factor/recovery-codes');

export const adminResetTwoFactor = (userId: string) =>
  post(`/api/admin/two-factor/users/${encodeURIComponent(userId)}/reset`);
