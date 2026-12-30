/**
 * Public result surface of `useSessionLifecycle`.
 *
 * Split out of the hook module to keep it under the 800-line hard ceiling
 * (rule 18). Types only — no runtime code, so consumers importing this pay
 * nothing at runtime.
 */

import type {
  NodeResponse,
  PromptDeliveryIntent,
  SessionAccessSummary,
  TaskExecutionStep,
  WorkspaceResponse,
} from '@simple-agent-manager/shared';

import type { ChatConnectionState } from '../../hooks/useChatWebSocket';
import type { useWorkspacePorts } from '../../hooks/useWorkspacePorts';
import type { ChatMessageResponse, ChatSessionResponse, SessionStateSnapshot } from '../../lib/api';
import type { HistoryTarget } from '../../lib/message-paging';
import type { FilePanelState } from './session-lifecycle-helpers';
import type { AgentActivityState, SessionState } from './types';
import type { WakeWait } from './useWakeProgress';

export interface UseSessionLifecycleResult {
  session: ChatSessionResponse | null;
  messages: ChatMessageResponse[];
  hasMore: boolean;
  /** Nothing loaded yet and the first load is outstanding. */
  loading: boolean;
  /** Why the first load failed; a failed background refresh keeps the transcript. */
  error: string | null;
  sessionState: SessionState;
  taskEmbed: ChatSessionResponse['task'] | null;
  workspace: WorkspaceResponse | null;
  node: NodeResponse | null;
  detectedPorts: ReturnType<typeof useWorkspacePorts>['ports'];
  followUp: string;
  setFollowUp: (v: string) => void;
  sendingFollowUp: boolean;
  uploading: boolean;
  isResuming: boolean;
  resumeStartedAt: number | null;
  resumeError: string | null;
  clearResumeError: () => void;
  connectionState: ChatConnectionState;
  showConnectionBanner: boolean;
  retryWs: () => void;
  agentActivity: AgentActivityState;
  /**
   * Whether the agent's adapter can take a message mid-turn. Null until the VM agent
   * reports it (older agents never do).
   */
  steeringSupported: boolean | null;
  /**
   * When the chat began coming back from a restart of its VM agent (not a wake or a first start),
   * by the VM agent's clock; null when it is not restarting.
   */
  agentRestartStartedAt: number | null;
  /** Debounced working signal used only by CompletionDock to swallow brief idle reversals. */
  completionDockWorking: boolean;
  /** True while a wake is in flight (hydrated from D1 or pushed over the socket). */
  isWaking: boolean;
  /** Current wake phase, or null before the replacement runner reports a step. */
  wakePhase: TaskExecutionStep | null;
  /** Why the wake is waiting, when the server knows. */
  wakeWait: WakeWait | null;
  staleNotice: boolean;
  dismissStaleNotice: () => void;
  currentPlan: SessionStateSnapshot['currentPlan'];
  promptStartedAt: number | null;
  firstItemIndex: number;
  showScrollButton: boolean;
  setShowScrollButton: (v: boolean) => void;
  idleCountdownMs: number | null;
  filePanel: FilePanelState;
  setFilePanel: (v: FilePanelState) => void;
  handleFileClick: (path: string, line?: number | null) => void;
  handleOpenFileBrowser: () => void;
  handleOpenGitChanges: () => void;
  handleCancelPrompt: () => void;
  /** True while an interrupt request is in flight, so the control can show progress. */
  cancelling: boolean;
  /** Message from a failed interrupt attempt, surfaced beside the control. */
  cancelError: string | null;
  /** `steer` adds the message to the running turn when the agent's runtime can; else it queues. */
  handleSendFollowUp: (deliveryIntent?: PromptDeliveryIntent) => Promise<void>;
  handleUploadFiles: (files: FileList | File[] | null) => void;
  attachments: import('../../pages/project-chat/useAttachments').AttachmentUploadState[];
  removeAttachment: (index: number) => void;
  uploadError: string | null;
  loadMore: () => Promise<void>;
  /** Pages older history in until the target message (or, without an id, time) is loaded. */
  loadUntil: (target: HistoryTarget) => Promise<void>;
  loadingMore: boolean;
  transcribeApiUrl: string;
  /** Apply a fresh shared-access summary for this session. */
  applySessionAccess: (access: SessionAccessSummary) => void;
}
