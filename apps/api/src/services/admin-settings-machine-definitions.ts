import {
  type AdminSettingDefinition,
  integerDefinition,
  switchDefinition,
} from './admin-setting-definitions';

export const DEFAULT_MACHINES_PER_USER = 5;
export const DEFAULT_MACHINE_JOIN_CODE_MINUTES = 15;

export type MachineSettingName =
  | 'machines.registrationEnabled'
  | 'machines.maxPerUser'
  | 'machines.joinCodeMinutes';

export const MACHINE_SETTINGS: readonly AdminSettingDefinition[] = [
  switchDefinition(
    'machines.registrationEnabled',
    true,
    'Operations',
    'Lets people add their own machines to a compute pool. Turning it off stops new machines from joining; machines that already joined keep working.',
    {}
  ),
  integerDefinition(
    'machines.maxPerUser',
    DEFAULT_MACHINES_PER_USER,
    'Operations',
    "Most machines one person can have in SAM at a time. Each machine uses one tunnel and one DNS record in this installation's Cloudflare account.",
    { min: 1, max: 100 }
  ),
  integerDefinition(
    'machines.joinCodeMinutes',
    DEFAULT_MACHINE_JOIN_CODE_MINUTES,
    'Operations',
    'Minutes the one-time code for adding a machine stays valid.',
    { min: 1, max: 1440 }
  ),
];
