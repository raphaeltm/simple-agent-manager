import { type AdminSettingDefinition, integerDefinition } from './admin-setting-definitions';
import { DEFAULT_KEPT_SAVE_DAYS, DEFAULT_KEPT_SAVES_PER_CHAT } from './session-kept-save-settings';

export const KEPT_SAVE_SETTINGS: AdminSettingDefinition[] = [
  integerDefinition(
    'chat.keptSaveDays',
    DEFAULT_KEPT_SAVE_DAYS,
    'Chat',
    "Days SAM keeps a sleeping chat's save after a wake could not restore its files. The agent in that chat can recover the save until then. A change applies to saves kept from then on.",
    { min: 1, max: 90 }
  ),
  integerDefinition(
    'chat.keptSavesPerChat',
    DEFAULT_KEPT_SAVES_PER_CHAT,
    'Chat',
    'Most saves SAM keeps for one chat after failed restores. At the limit a new one is not kept, so the oldest work is never pushed out. Each save can use up to SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES of storage.',
    { min: 1, max: 100 }
  ),
];
