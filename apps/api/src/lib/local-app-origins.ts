/**
 * Local development serves the app from Vite (`pnpm dev`) while BASE_DOMAIN is empty or names
 * localhost. One definition, so BetterAuth's trusted origins (auth.ts) and the passkey relying
 * party (services/two-factor/config.ts) cannot drift apart.
 */
export const LOCAL_APP_ORIGINS = ['http://localhost:5173', 'http://localhost:3000'] as const;

export function isLocalDevelopmentDomain(baseDomain: string | undefined): boolean {
  return !baseDomain || baseDomain.includes('localhost');
}
