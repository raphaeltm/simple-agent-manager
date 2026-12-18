/**
 * Installation-derived identity for second factors. Nothing here is hardcoded: the relying party,
 * origins and authenticator-app label all come from BASE_DOMAIN (constitution Principle XI).
 */
import type { Env } from '../../env';
import { isLocalDevelopmentDomain, LOCAL_APP_ORIGINS } from '../../lib/local-app-origins';
import { resolveAdminSetting } from '../admin-settings';
import { DEFAULT_TWO_FACTOR_STEP_UP_MAX_AGE_SECONDS } from '../admin-settings-two-factor-definitions';

export interface WebAuthnRelyingParty {
  /**
   * The host passkeys are bound to: `app.<BASE_DOMAIN>`, where every ceremony runs. Not the bare
   * BASE_DOMAIN: that would let any `*.BASE_DOMAIN` page (workspace ports run user code) ask the
   * browser for these passkeys. Changing it, or BASE_DOMAIN, orphans every registered passkey.
   */
  rpID: string;
  /** Shown by passkey managers next to the saved passkey. */
  rpName: string;
  /** Where the ceremony runs: the app, never the API host or a workspace subdomain. */
  expectedOrigins: string[];
}

export function webAuthnRelyingParty(env: Pick<Env, 'BASE_DOMAIN'>): WebAuthnRelyingParty {
  if (isLocalDevelopmentDomain(env.BASE_DOMAIN)) {
    return {
      rpID: 'localhost',
      rpName: twoFactorIssuer(env),
      expectedOrigins: [...LOCAL_APP_ORIGINS],
    };
  }
  return {
    rpID: `app.${env.BASE_DOMAIN}`,
    rpName: twoFactorIssuer(env),
    expectedOrigins: [`https://app.${env.BASE_DOMAIN}`],
  };
}

/** Label authenticator apps and passkey managers show, unique per installation. */
export function twoFactorIssuer(env: Pick<Env, 'BASE_DOMAIN'>): string {
  return env.BASE_DOMAIN ? `SAM (${env.BASE_DOMAIN})` : 'SAM';
}

/** Fails safe to the code default if the setting cannot be read as a positive integer. */
export async function resolveStepUpMaxAgeMs(env: Env): Promise<number> {
  const seconds = Number(await resolveAdminSetting(env, 'security.twoFactorStepUpMaxAgeSeconds'));
  return (
    (Number.isInteger(seconds) && seconds > 0
      ? seconds
      : DEFAULT_TWO_FACTOR_STEP_UP_MAX_AGE_SECONDS) * 1000
  );
}
