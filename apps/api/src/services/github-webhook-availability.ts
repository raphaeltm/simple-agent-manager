import { AppError } from '../middleware/error';
import {
  type AdminSettingsUnavailableError,
  type ConfigFailureCategory,
} from './admin-settings-unavailable';

// Protocol safety ceilings, not runtime tuning: GitHub closes the connection at 10s.
// https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks
export const GITHUB_WEBHOOK_REQUEST_DEADLINE_MS = 9_000;
export type GitHubWebhookStep =
  | 'body'
  | 'secret'
  | 'signature'
  | 'installation'
  | 'repository'
  | 'project_events'
  | 'pull_request'
  | 'trigger_intake';

/** Safe by construction: no raw cause or message survives this boundary. */
export class GitHubWebhookUnavailableError extends AppError {
  constructor(
    readonly step: GitHubWebhookStep,
    readonly category: ConfigFailureCategory,
    readonly operation?: AdminSettingsUnavailableError['diagnostic']
  ) {
    super(
      503,
      'GITHUB_WEBHOOK_UNAVAILABLE',
      'Webhook intake is temporarily unavailable. Retry the delivery.'
    );
  }
}
