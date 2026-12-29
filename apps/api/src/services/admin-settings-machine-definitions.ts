import {
  type AdminSettingDefinition,
  integerDefinition,
  switchDefinition,
} from './admin-setting-definitions';

export const DEFAULT_MACHINES_PER_USER = 5;
export const DEFAULT_MACHINE_JOIN_CODE_MINUTES = 15;
export const DEFAULT_MACHINE_JOIN_ATTEMPTS_PER_MINUTE = 20;
export const DEFAULT_MACHINE_KEY_REQUESTS_PER_MINUTE = 300;
export const DEFAULT_MACHINE_KEEP_FILES_DAYS = 7;
export const DEFAULT_MACHINE_UPDATE_WAIT_MINUTES = 5;
export const DEFAULT_MACHINE_TOOL_UPDATE_PROOF_SECONDS = 120;
export const DEFAULT_MACHINE_TOOL_UPDATE_REQUEST_MINUTES = 10;
export const DEFAULT_MACHINE_TOOL_UPDATE_FACTOR_HOURS = 24;
export const DEFAULT_MACHINE_TOOL_UPDATE_LOST_MINUTES = 120;

export type MachineLimitName =
  | 'machines.maxPerUser'
  | 'machines.joinCodeMinutes'
  | 'machines.joinAttemptsPerMinute'
  | 'machines.keyRequestsPerMinute'
  | 'machines.keepFilesDays'
  | 'machines.updateWaitMinutes'
  | 'machines.toolUpdateProofSeconds'
  | 'machines.toolUpdateRequestMinutes'
  | 'machines.toolUpdateFactorHours'
  | 'machines.toolUpdateLostMinutes';
export type MachineSettingName =
  'machines.registrationEnabled' | 'machines.toolUpdatesEnabled' | MachineLimitName;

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
    'Minutes the one-time code for adding a machine, or for its lock, stays valid.',
    { min: 1, max: 1440 }
  ),
  integerDefinition(
    'machines.joinAttemptsPerMinute',
    DEFAULT_MACHINE_JOIN_ATTEMPTS_PER_MINUTE,
    'Operations',
    'Attempts to use a join code allowed per minute from one internet address, and how many codes, updates of a tool or new passkeys for a lock one person can send per minute. Joining is rare, so a low number only slows down guessing.',
    { min: 1, max: 10_000 }
  ),
  integerDefinition(
    'machines.keyRequestsPerMinute',
    DEFAULT_MACHINE_KEY_REQUESTS_PER_MINUTE,
    'Operations',
    'Access renewals allowed per minute from one internet address. Every machine asks about every two minutes, and every three seconds while `machine lock` waits for a passkey there, so raise this when very many share one address.',
    { min: 1, max: 100_000 }
  ),
  integerDefinition(
    'machines.keepFilesDays',
    DEFAULT_MACHINE_KEEP_FILES_DAYS,
    'Operations',
    "Days a person's own machine keeps the files of a sleeping chat, so that it goes on at once and with everything it had. Files of a chat that ended go within minutes, and a machine whose disk is nearly full deletes the longest-sleeping ones earlier. A chat can also wake from its backup in SAM. Files never stay longer than that backup, which SAM keeps for 7 days unless the installation says otherwise.",
    { min: 1, max: 365 }
  ),
  integerDefinition(
    'machines.updateWaitMinutes',
    DEFAULT_MACHINE_UPDATE_WAIT_MINUTES,
    'Operations',
    "Minutes a chat waits for a person's own machine that is still updating itself after an update of SAM, when its pool has no other machine that can take it. A machine asks for its update about every two minutes and then downloads it. 0 refuses the chat at once.",
    // Below the 20 minutes after which a queued run counts as stuck (`DEFAULT_TASK_STUCK_QUEUED_TIMEOUT_MS`).
    { min: 0, max: 15 }
  ),
  switchDefinition(
    'machines.toolUpdatesEnabled',
    true,
    'Operations',
    "Lets people update Docker on a machine they added, or switch it on and off on a Mac, from the machine's page. Each time needs two-factor authentication, and the machine only does what is built into SAM's own program there. While this is off, a machine cannot start a request that already waits for it either.",
    // Software on people's computers changes only when SAM knows that it may.
    { unavailableValue: false }
  ),
  integerDefinition(
    'machines.toolUpdateProofSeconds',
    DEFAULT_MACHINE_TOOL_UPDATE_PROOF_SECONDS,
    'Operations',
    'Seconds within which a person must have used their second factor to update a tool on their own machine, or to switch Docker on a Mac. Each use starts one request.',
    { min: 30, max: 600 }
  ),
  integerDefinition(
    'machines.toolUpdateRequestMinutes',
    DEFAULT_MACHINE_TOOL_UPDATE_REQUEST_MINUTES,
    'Operations',
    'Minutes a confirmed update or Docker switch waits for the machine to collect it. After that it never runs. A machine that is on asks about every two minutes.',
    { min: 3, max: 60 }
  ),
  integerDefinition(
    'machines.toolUpdateFactorHours',
    DEFAULT_MACHINE_TOOL_UPDATE_FACTOR_HOURS,
    'Operations',
    'Hours a person cannot update tools or switch Docker on their machines after a change to their two-factor authentication. If this installation can send email, SAM tells them about that change, so they have this long to react when someone else made it.',
    // Someone with a stolen administrator session could shorten it, and then add a factor of their own.
    { min: 24, max: 168 }
  ),
  integerDefinition(
    'machines.toolUpdateLostMinutes',
    DEFAULT_MACHINE_TOOL_UPDATE_LOST_MINUTES,
    'Operations',
    'Minutes after which an update or Docker switch that a machine began, and never reported on, counts as lost. After that the person can ask for another one.',
    // The machine alone may prepare for 15 minutes before it installs.
    { min: 60, max: 1440 }
  ),
];
