import { DEFAULT_ROW_USAGE_INTERVAL_MS } from '@simple-agent-manager/project-data';

import {
  type AdminSettingDefinition,
  integerDefinition,
  switchDefinition,
} from './admin-setting-definitions';
import {
  OPERATIONS_TELEMETRY_DEFAULTS,
  OPERATIONS_TELEMETRY_DESCRIPTIONS,
  OPERATIONS_TELEMETRY_RANGES,
  type OperationsTelemetrySettingKey,
} from './operations-telemetry-defaults';

export const OPERATIONS_TELEMETRY_SETTINGS: AdminSettingDefinition[] = (
  Object.keys(OPERATIONS_TELEMETRY_DEFAULTS) as OperationsTelemetrySettingKey[]
).map((key) =>
  integerDefinition(
    `operations.${key}`,
    OPERATIONS_TELEMETRY_DEFAULTS[key],
    'Operations',
    OPERATIONS_TELEMETRY_DESCRIPTIONS[key],
    OPERATIONS_TELEMETRY_RANGES[key]
  )
);

OPERATIONS_TELEMETRY_SETTINGS.push(
  // A kill switch: an unusable stored value stops the predictions.
  switchDefinition(
    'operations.memoryPredictionShadowEnabled',
    true,
    'Operations',
    'Record memory predictions when a VM task is dispatched. They are only compared later with real use and never change a task.',
    { unavailableValue: false }
  ),
  integerDefinition(
    'operations.projectDataRowUsageIntervalMs',
    DEFAULT_ROW_USAGE_INTERVAL_MS,
    'Operations',
    'ProjectData per-operation row usage log interval in milliseconds; refreshed each usage window.',
    { min: 60_000, max: 24 * 60 * 60_000 }
  )
);
