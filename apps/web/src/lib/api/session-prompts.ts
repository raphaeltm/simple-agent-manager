import type { PromptDeliveryIntent, TaskAttachment } from '@simple-agent-manager/shared';

import { request } from './client';

/** Pushes an idle session's cleanup deadline out; the next follow-up resumes it. */
export async function resetIdleTimer(
  projectId: string,
  sessionId: string
): Promise<{ cleanupAt: number }> {
  return request<{ cleanupAt: number }>(
    `/api/projects/${projectId}/sessions/${sessionId}/idle-reset`,
    {
      method: 'POST',
    }
  );
}

/**
 * The prompt route's answer. Durable delivery names the transcript row it stored
 * (`messageId`); the direct path to a live agent does not.
 */
export interface SentFollowUpPrompt {
  status: string;
  sessionId?: string;
  message?: string;
  messageId?: string;
}

/**
 * Send a follow-up prompt via the REST API. `steer` asks the server to add it to the
 * agent's running turn; the server falls back to the queue, visibly, when it cannot.
 */
export async function sendFollowUpPrompt(
  projectId: string,
  sessionId: string,
  content: string,
  attachments?: TaskAttachment[],
  deliveryIntent: PromptDeliveryIntent = 'queue'
): Promise<SentFollowUpPrompt> {
  return request<SentFollowUpPrompt>(`/api/projects/${projectId}/sessions/${sessionId}/prompt`, {
    method: 'POST',
    body: JSON.stringify({
      content,
      attachments,
      ...(deliveryIntent === 'steer' ? { deliveryIntent } : {}),
    }),
  });
}
