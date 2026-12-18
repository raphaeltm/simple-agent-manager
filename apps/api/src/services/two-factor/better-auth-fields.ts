/**
 * BetterAuth `additionalFields` for two-factor state (migration 0273). All are `input: false`:
 * only SAM's server code writes them, never a client through BetterAuth's update endpoints.
 * No `defaultValue` on the session fields: BetterAuth spreads defaults over the overrides SAM
 * passes to `createSession`, which would erase the `credential` marker (session-factory.ts).
 */
import {
  TWO_FACTOR_ENABLED_FIELD,
  TWO_FACTOR_METHOD_FIELD,
  TWO_FACTOR_VERIFIED_AT_FIELD,
} from './session-state';

export const twoFactorUserFields = {
  [TWO_FACTOR_ENABLED_FIELD]: {
    type: 'boolean',
    required: false,
    defaultValue: false,
    input: false,
  },
} as const;

export const twoFactorSessionFields = {
  [TWO_FACTOR_VERIFIED_AT_FIELD]: { type: 'date', required: false, input: false },
  [TWO_FACTOR_METHOD_FIELD]: { type: 'string', required: false, input: false },
} as const;
