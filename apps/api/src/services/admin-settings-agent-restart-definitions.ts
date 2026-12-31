import { type AdminSettingDefinition, integerDefinition } from './admin-setting-definitions';
import {
  DEFAULT_RESTART_CONTINUATION_LIMIT,
  DEFAULT_RESTART_CONTINUATION_WINDOW_MINUTES,
} from './agent-restart-settings';

export const AGENT_RESTART_SETTINGS: AdminSettingDefinition[] = [
  // The VM agent keeps one more cut-off turn than this maximum (maxCutOffTurns in
  // packages/vm-agent/internal/server/session_restart_memory.go), so the highest limit can still stop
  // a chat. Raise both together; TestRememberedCutOffTurnsOutlastTheHighestLimit checks it.
  integerDefinition(
    'chat.restartContinuationLimit',
    DEFAULT_RESTART_CONTINUATION_LIMIT,
    'Chat',
    'How many times in a row, within the window below, SAM lets a chat continue by itself after a restart of the SAM agent on its machine cut off its work. The count starts over when the chat finishes a turn. Past the limit the next cut-off turn is not continued: the chat says why and waits for a message. 0 never continues by itself.',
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
