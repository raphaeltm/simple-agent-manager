import {
  type AdminSettingDefinition,
  integerDefinition,
  switchDefinition,
} from './admin-setting-definitions';

export const COMMAND_LIMITS = [
  [
    'timeoutMs',
    900000,
    1,
    3600000,
    'Maximum run duration in milliseconds, including setup and Git checks.',
  ],
  [
    'history',
    50,
    1,
    200,
    'Most recent runs shown in a chat. Prerequisite checks always use the full set of latest results.',
  ],
  [
    'output',
    8192,
    1,
    32768,
    'Characters kept from the end of a command’s output (stdout, then stderr). The exact value of its key is replaced with [REDACTED].',
  ],
  ['secretBytes', 16384, 1, 65536, 'Maximum bytes per reserved value supplied by an owner.'],
  [
    'requestBytes',
    262144,
    4096,
    1048576,
    'Maximum bytes for command proposals, owner decisions and VM callbacks.',
  ],
  [
    'reconcileBatch',
    5,
    1,
    20,
    'Maximum status probes per five-minute sweep. Also limits each notification batch.',
  ],
  [
    'reconcileIntervalMs',
    300000,
    1000,
    3600000,
    'Minimum delay in milliseconds between automatic checks of an unresolved run.',
  ],
  [
    'reconcileTimeoutMs',
    5000,
    100,
    10000,
    'Time allowed in milliseconds for each background VM status request.',
  ],
  [
    'reconcileMaxAttempts',
    3,
    1,
    12,
    'Consecutive inconclusive probes before automatic checks stop. Manual status checks stay available.',
  ],
  [
    'noticeRetryMs',
    3600000,
    60000,
    86400000,
    'Time in milliseconds to keep trying to notify the chat of an outcome.',
  ],
] as const;
export type ApprovedCommandSettingName =
  `approvedCommands.${'enabled' | (typeof COMMAND_LIMITS)[number][0]}`;
export const APPROVED_COMMAND_SETTINGS: AdminSettingDefinition[] = [
  switchDefinition(
    'approvedCommands.enabled',
    false,
    'Operations',
    'Allow workspace agents to propose and run commands reviewed by a project owner. Needs a VM workspace. A command with a key runs in the agent’s container, where the agent and other code could read the key during the run. SAM keeps command output and shows it to the agent and project members.',
    { unavailableValue: false }
  ),
  ...COMMAND_LIMITS.map(([key, defaultValue, min, max, description]) =>
    integerDefinition(`approvedCommands.${key}`, defaultValue, 'Operations', description, {
      min,
      max,
    })
  ),
];
