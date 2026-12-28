import { type AdminSettingDefinition, integerDefinition } from './admin-setting-definitions';
import {
  DEFAULT_RESTART_CONTINUATION_LIMIT,
  DEFAULT_RESTART_CONTINUATION_WINDOW_MINUTES,
} from './agent-restart-settings';

export const AGENT_RESTART_SETTINGS: AdminSettingDefinition[] = [
  integerDefinition(
    'chat.restartContinuationLimit',
    DEFAULT_RESTART_CONTINUATION_LIMIT,
    'Chat',
    'How many times in a row, within the window below, SAM lets a chat continue by itself after a restart of the SAM agent on its machine cut off its work. The count starts over when the chat finishes a turn. At the limit the chat says why it stopped and waits for a message. 0 never continues by itself.',
    { min: 0, max: 20 }
  ),
  integerDefinition(
    'chat.restartContinuationWindowMinutes',
    DEFAULT_RESTART_CONTINUATION_WINDOW_MINUTES,
    'Chat',
    'Minutes in which the cut-off turns above are counted.',
    { min: 1, max: 1440 }
  ),
];
