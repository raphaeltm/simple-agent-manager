import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  TaskRunnerContext,
  TaskRunnerState,
} from '../../src/durable-objects/task-runner/types';
import { handleAttachmentTransfer } from '../../src/durable-objects/task-runner/workspace-ready-steps';
import type { Env } from '../../src/env';
import { transferInitialPromptAttachments } from '../../src/services/prompt-attachments';
import { agentOnVm } from './helpers/provider-limit-restore';

const testEnv = env as unknown as Env;
const originalFetch = globalThis.fetch.bind(globalThis);
afterEach(() => vi.restoreAllMocks());

describe('initial attachment delivery feedback', () => {
  it('marks the first task message failed, then clears it when the real step retries successfully', async () => {
    const f = await agentOnVm('task');
    const attachment = {
      uploadId: crypto.randomUUID(),
      filename: 'synthetic.bin',
      size: 1024,
      contentType: 'application/octet-stream',
    };
    const key = `temp-uploads/${f.userId}/${attachment.uploadId}/${attachment.filename}`;
    await testEnv.R2.put(key, new Uint8Array(1024));
    const messageId = await f.stub.persistMessage(
      f.chatSessionId,
      'user',
      'Inspect the synthetic attachment',
      JSON.stringify({ attachments: [attachment] })
    );
    let responseStatus = 413;
    const requests: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      if (!new URL(request.url).pathname.endsWith('/files/upload'))
        return originalFetch(input, init);
      requests.push(new URL(request.url).pathname);
      if (responseStatus !== 200)
        return new Response('private diagnostics', { status: responseStatus });
      const reader = request.body!.getReader();
      while (!(await reader.read()).done) {
        /* consume the wire stream */
      }
      return Response.json({ ok: true });
    });
    const advanceToStep = vi.fn();
    const state = {
      taskId: f.taskId,
      projectId: f.projectId,
      userId: f.userId,
      config: { attachments: [attachment] },
      stepResults: { nodeId: f.nodeId, workspaceId: f.workspaceId, chatSessionId: f.chatSessionId },
    } as TaskRunnerState;
    const rc = {
      env: testEnv,
      updateD1ExecutionStep: vi.fn(),
      assertRecoveryAuthority: vi.fn(),
      advanceToStep,
    } as unknown as TaskRunnerContext;
    await expect(handleAttachmentTransfer(state, rc)).rejects.toMatchObject({ permanent: true });
    expect(advanceToStep).not.toHaveBeenCalled();
    const metadata = () =>
      runInDurableObject(
        f.stub,
        (_instance, storage) =>
          JSON.parse(
            String(
              storage.storage.sql
                .exec('SELECT tool_metadata FROM chat_messages WHERE id=?', messageId)
                .one().tool_metadata
            )
          ) as Record<string, unknown>
      );
    expect(await metadata()).toMatchObject({ deliveryState: 'failed', attachments: [attachment] });
    // A stale workspace or another session cannot rewrite this message.
    await f.stub.recordInitialAttachmentDelivery(f.chatSessionId, 'stale-workspace', 'queued');
    const otherSession = await f.stub.createSession(f.workspaceId, 'Another chat');
    await f.stub.recordInitialAttachmentDelivery(otherSession, f.workspaceId, 'queued');
    expect(await metadata()).toMatchObject({ deliveryState: 'failed' });
    responseStatus = 200;
    await handleAttachmentTransfer(state, rc);
    expect(await metadata()).toMatchObject({ deliveryState: 'queued' });
    expect(advanceToStep).toHaveBeenCalledExactlyOnceWith(state, 'agent_session');
    expect(requests).toHaveLength(2);
    expect(await testEnv.R2.head(key)).toBeNull();
  });

  it('does not replace a transfer result or error when message feedback is unavailable', async () => {
    const f = await agentOnVm('conversation');
    const attachment = {
      uploadId: crypto.randomUUID(),
      filename: 'synthetic.bin',
      size: 1,
      contentType: 'application/octet-stream',
    };
    await testEnv.R2.put(
      `temp-uploads/${f.userId}/${attachment.uploadId}/${attachment.filename}`,
      new Uint8Array(1)
    );
    // Only the feedback dependency fails: keep the actual transfer and R2 boundaries.
    const brokenEnv = {
      ...testEnv,
      PROJECT_DATA: {
        idFromName: () => {
          throw new Error('feedback unavailable');
        },
      },
    } as unknown as Env;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const reader = (init!.body as ReadableStream<Uint8Array>).getReader();
      while (!(await reader.read()).done) {
        /* consume */
      }
      return new Response(null);
    });
    const input = {
      env: brokenEnv,
      userId: f.userId,
      projectId: f.projectId,
      chatSessionId: f.chatSessionId,
      nodeId: f.nodeId,
      workspaceId: f.workspaceId,
      attachments: [attachment],
    };
    await expect(transferInitialPromptAttachments(input)).resolves.toBeUndefined();
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(null, { status: 413 }));
    await testEnv.R2.put(
      `temp-uploads/${f.userId}/${attachment.uploadId}/${attachment.filename}`,
      new Uint8Array(1)
    );
    await expect(transferInitialPromptAttachments(input)).rejects.toMatchObject({
      permanent: true,
      message: 'Attachment transfer failed for synthetic.bin: 413',
    });
  });
});
