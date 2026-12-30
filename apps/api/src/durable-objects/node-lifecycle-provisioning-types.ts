import type { DirectProvisioningInput } from '../services/direct-provisioning';

export const DIRECT_PROVISIONING_KEY = 'direct-provisioning:v1';
export const DEFAULT_NODE_PROVISIONING_REQUEST_TIMEOUT_MS = 5_000;
export const DEFAULT_NODE_PROVISIONING_RETRY_INTERVAL_MS = 30_000;
export const DEFAULT_NODE_PROVISIONING_MAX_AGE_MS = 15 * 60_000;
export const DEFAULT_NODE_PROVISIONING_MAX_ATTEMPTS = 30;

export interface DirectProvisioningIntent {
  input: DirectProvisioningInput;
  initialIncarnationId: string;
  incarnationId: string;
  createdAt: number;
  allocationComplete?: boolean;
  /**
   * Set (durably, before the POST) when an attempt is about to send the provider create.
   * `false` proves no attempt ever sent one, so a resumed attempt may create instead of
   * reconciling. Absent on intents persisted before this field: treated as "may have created".
   */
  providerCreateRequested?: boolean;
  nextAttemptAt: number | null;
  attempts: number;
  status: 'pending' | 'reporting' | 'complete' | 'failed' | 'unresolved';
  reportAttempts?: number;
  reportError?: string;
  lastError: string | null;
  /** Last completed attempt proved a transient tunnel failure before any provider create. */
  tunnelFailureBeforeVm?: boolean;
}
