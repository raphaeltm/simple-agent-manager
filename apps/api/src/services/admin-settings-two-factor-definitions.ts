import { type AdminSettingDefinition, integerDefinition } from './admin-setting-definitions';

export type TwoFactorSettingName =
  | 'security.twoFactorStepUpMaxAgeSeconds'
  | 'security.twoFactorMaxFailedAttempts'
  | 'security.twoFactorLockoutSeconds';

/** How long a second-factor check stays "recent" for actions that require one (step-up). */
export const DEFAULT_TWO_FACTOR_STEP_UP_MAX_AGE_SECONDS = 600;
/** Consecutive wrong codes, across all of a user's sessions, before verification locks. */
export const DEFAULT_TWO_FACTOR_MAX_FAILED_ATTEMPTS = 10;
/** How long verification stays locked after too many wrong codes. */
export const DEFAULT_TWO_FACTOR_LOCKOUT_SECONDS = 900;

export const TWO_FACTOR_SETTINGS: AdminSettingDefinition[] = [
  integerDefinition(
    'security.twoFactorStepUpMaxAgeSeconds',
    DEFAULT_TWO_FACTOR_STEP_UP_MAX_AGE_SECONDS,
    'Security',
    'Seconds a second-factor check counts as recent. Actions that require a fresh check (managing two-factor methods, and future sensitive settings) ask again after this.',
    { min: 60, max: 86_400 }
  ),
  integerDefinition(
    'security.twoFactorMaxFailedAttempts',
    DEFAULT_TWO_FACTOR_MAX_FAILED_ATTEMPTS,
    'Security',
    'Wrong two-factor codes in a row, across all of one account’s sessions, before verification is locked for that account.',
    { min: 3, max: 100 }
  ),
  integerDefinition(
    'security.twoFactorLockoutSeconds',
    DEFAULT_TWO_FACTOR_LOCKOUT_SECONDS,
    'Security',
    'Seconds two-factor verification stays locked after too many wrong codes.',
    { min: 60, max: 86_400 }
  ),
];
