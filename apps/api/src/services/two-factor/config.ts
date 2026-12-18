/**
 * Installation-derived identity for second factors. Nothing here is hardcoded: the relying party,
 * origins and authenticator-app label all come from BASE_DOMAIN (constitution Principle XI).
 */
import type { Env } from '../../env';
import { resolveAdminSetting } from '../admin-settings';

/** Local development serves the app from Vite on localhost (mirrors `trustedOrigins` in auth.ts). */
function isLocalDevelopment(baseDomain: string | undefined): boolean {
  return !baseDomain || baseDomain.includes('localhost');
}

export interface WebAuthnRelyingParty {
  /** The registrable domain passkeys are bound to: every `*.BASE_DOMAIN` page may use them. */
  rpID: string;
  /** Shown by passkey managers next to the saved passkey. */
  rpName: string;
  /** Where the ceremony runs: the app, never the API host or a workspace subdomain. */
  expectedOrigins: string[];
}

export function webAuthnRelyingParty(env: Pick<Env, 'BASE_DOMAIN'>): WebAuthnRelyingParty {
  if (isLocalDevelopment(env.BASE_DOMAIN)) {
    return {
      rpID: 'localhost',
      rpName: twoFactorIssuer(env),
      expectedOrigins: ['http://localhost:5173', 'http://localhost:3000'],
    };
  }
  return {
    rpID: env.BASE_DOMAIN,
    rpName: twoFactorIssuer(env),
    expectedOrigins: [`https://app.${env.BASE_DOMAIN}`],
  };
}

/** Label authenticator apps and passkey managers show, unique per installation. */
export function twoFactorIssuer(env: Pick<Env, 'BASE_DOMAIN'>): string {
  return env.BASE_DOMAIN ? `SAM (${env.BASE_DOMAIN})` : 'SAM';
}

export async function resolveStepUpMaxAgeMs(env: Env): Promise<number> {
  return Number(await resolveAdminSetting(env, 'security.twoFactorStepUpMaxAgeSeconds')) * 1000;
}
