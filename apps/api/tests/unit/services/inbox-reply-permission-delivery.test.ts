import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const edge = vi.hoisted(() => ({ answer: vi.fn(), probe: vi.fn(), send: vi.fn() }));
const chat = vi.hoisted(() => ({ accept: vi.fn(), enrich: vi.fn(), cancel: vi.fn() }));
vi.mock('drizzle-orm/d1', () => ({ drizzle: vi.fn(() => ({})) }));
vi.mock('../../../src/services/mention-enrichment', () => ({
  enrichMessageWithMentions: chat.enrich,
}));
vi.mock('../../../src/services/session-snapshots', () => ({
  cancelScheduledSessionSleep: chat.cancel,
}));
vi.mock('../../../src/routes/chat-acp-interactions', () => ({
  answerAgentInteraction: edge.answer,
}));
vi.mock('../../../src/services/node-agent', () => ({
  nodeAgentRequest: edge.probe,
  sendPromptToAgentOnNode: edge.send,
  NodeAgentHttpError: class extends Error {},
}));
vi.mock('../../../src/services/project-data', () => ({
  wakeSession: vi.fn(),
  acceptPromptDelivery: chat.accept,
}));

import type { Env } from '../../../src/env';
import { AppError } from '../../../src/middleware/error';
import { type AuthorizedSendChat, sendChat } from '../../../src/services/send-chat';
import {
  DefaultVmPromptDeliveryAdapter,
  type VmPromptDeliveryAdapterInput,
} from '../../../src/services/vm-prompt-delivery-adapter';

const protocol = JSON.parse(
  readFileSync(
    new URL('../../../../../tests/fixtures/durable-execution-protocol-v1.json', import.meta.url),
    'utf8'
  )
);
const permission = {
  interactionId: '11111111-1111-4111-8111-111111111111',
  answer: {
    answerKey: 'stable-rejection-key',
    decision: {
      kind: 'selected_option',
      optionId: 'reject-once',
      answerHash: 'a'.repeat(64),
    },
  },
};

function harness() {
  const first = vi.fn().mockResolvedValue({
    workspace_id: 'workspace-1',
    user_id: 'user-1',
    workspace_status: 'running',
    node_id: 'node-1',
    node_status: 'running',
    node_health_status: 'healthy',
    agent_version: 'v1',
    node_runtime: 'vm',
    agent_session_id: 'acp-1',
    agent_session_status: 'running',
    agent_session_updated_at: '2026-11-20T00:00:00Z',
    snapshot_sleep_status: null,
    snapshot_runtime: null,
  });
  const prepare = vi.fn(() => ({ bind: vi.fn(() => ({ first })) }));
  const env = { DATABASE: { prepare } } as unknown as Env;
  const input: VmPromptDeliveryAdapterInput = {
    projectId: 'project-1',
    allowLegacyVm: false,
    requestTimeoutMs: 1234,
    claim: {
      attemptId: 'attempt-1',
      mode: 'submit',
      message: {
        id: 'delivery-1',
        targetSessionId: 'chat-1',
        sourceTaskId: null,
        senderType: 'human',
        senderId: 'user-1',
        messageClass: 'deliver',
        deliveryState: 'delivering',
        content: 'Here is why I declined',
        metadata: { inboxReplyPermission: permission },
        sourceKind: 'inbox_reply',
        ackRequired: false,
        ackTimeoutMs: null,
        deliveryAttempts: 1,
        lastDeliveryAt: 1,
        expiresAt: 99,
        createdAt: 1,
        deliveredAt: null,
        ackedAt: null,
        promptMessageId: 'delivery-1',
        nextAttemptAt: 1,
        lastError: null,
        terminalReason: null,
        attemptId: 'attempt-1',
        attemptStartedAt: 1,
        runtimeIdentity: null,
        receiptState: null,
        receiptRuntimeIdentity: null,
        receiptCheckedAt: null,
        acceptedAt: null,
        adapterProtocolVersion: null,
        receiptSupported: null,
      },
    },
  };
  return { prepare, input, env, adapter: new DefaultVmPromptDeliveryAdapter(env) };
}

beforeEach(() => {
  vi.clearAllMocks();
  edge.answer.mockReset().mockResolvedValue({ accepted: true, state: 'answered' });
  edge.probe.mockResolvedValue(protocol.capabilities);
  edge.send.mockResolvedValue({
    ...protocol.newPrompt,
    sessionId: 'acp-1',
    receipt: { ...protocol.newPrompt.receipt, deliveryId: 'delivery-1' },
  });
});

describe('permission rejection owned by a durable inbox reply', () => {
  it.each([400, 404, 409, 401, 403])(
    'does not retry a permanent permission answer refusal (%s)',
    async (status) => {
      const { adapter, input, prepare } = harness();
      edge.answer.mockRejectedValue(new AppError(status, 'REFUSED', 'private decision payload'));
      const result = await adapter.submit(input);
      expect(result).toMatchObject({
        kind: 'failed',
        reason: status === 401 || status === 403 ? 'sender_unauthorized' : 'delivery_conflict',
      });
      expect(JSON.stringify(result)).not.toContain('private decision payload');
      expect(edge.answer).toHaveBeenCalledOnce();
      expect(prepare).not.toHaveBeenCalled();
      expect(edge.send).not.toHaveBeenCalled();
    }
  );

  it('steering retries permission rejection before probing the runtime', async () => {
    const { adapter, input, prepare } = harness();
    edge.answer.mockRejectedValueOnce(new Error('private upstream payload'));
    expect(await adapter.steer(input)).toMatchObject({ kind: 'retry', reason: 'not_ready' });
    expect(prepare).not.toHaveBeenCalled();
    expect(edge.probe).not.toHaveBeenCalled();
    expect(edge.send).not.toHaveBeenCalled();
    edge.answer.mockRejectedValueOnce(new AppError(409, 'REFUSED', 'private payload'));
    expect(await adapter.steer(input)).toMatchObject({
      kind: 'failed',
      reason: 'delivery_conflict',
    });
    expect(edge.probe).not.toHaveBeenCalled();
  });

  it('keeps a server-side permission failure retryable', async () => {
    const { adapter, input } = harness();
    edge.answer.mockRejectedValueOnce(new AppError(503, 'UPSTREAM', 'private transport payload'));
    expect(await adapter.submit(input)).toMatchObject({ kind: 'retry', reason: 'not_ready' });
    expect(edge.send).not.toHaveBeenCalled();
    expect(await adapter.submit(input)).toMatchObject({ kind: 'accepted' });
  });

  it('retries before resolving or sending, replays the same answer key, then delivers after acceptance', async () => {
    const { adapter, input, prepare, env } = harness();
    edge.answer.mockRejectedValueOnce(new Error('private upstream payload'));
    const failed = await adapter.submit(input);
    expect(failed).toMatchObject({ kind: 'retry', reason: 'not_ready' });
    expect(JSON.stringify(failed)).not.toContain('private upstream payload');
    expect(prepare).not.toHaveBeenCalled();
    expect(edge.probe).not.toHaveBeenCalled();
    expect(edge.send).not.toHaveBeenCalled();
    expect(await adapter.submit(input)).toMatchObject({ kind: 'accepted' });
    expect(edge.answer).toHaveBeenCalledTimes(2);
    for (const call of edge.answer.mock.calls)
      expect(call).toEqual([
        env,
        'user-1',
        'project-1',
        'chat-1',
        permission.interactionId,
        permission.answer,
      ]);
    expect(prepare).toHaveBeenCalled();
    expect(edge.send).toHaveBeenCalledOnce();
    expect(edge.answer.mock.invocationCallOrder[1]).toBeLessThan(
      edge.send.mock.invocationCallOrder[0]!
    );
  });

  it('withholds permission rejection and send when the side-effect fence refuses', async () => {
    const { adapter, input, prepare } = harness();
    input.beforeSideEffect = vi.fn().mockResolvedValue({
      kind: 'retry',
      reason: 'not_ready',
      error: 'Authority changed',
      runtimeIdentity: null,
      capabilities: null,
    });
    expect(await adapter.submit(input)).toMatchObject({
      kind: 'retry',
      error: 'Authority changed',
    });
    expect(input.beforeSideEffect).toHaveBeenCalledOnce();
    expect(edge.answer).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(edge.send).not.toHaveBeenCalled();
  });

  it('ignores permission-shaped metadata on an ordinary chat message and still sends it', async () => {
    const { adapter, input } = harness();
    input.claim.message.sourceKind = 'user_followup';
    expect(await adapter.submit(input)).toMatchObject({ kind: 'accepted' });
    expect(edge.answer).not.toHaveBeenCalled();
    expect(edge.send).toHaveBeenCalledOnce();
  });

  it.each(['agent_sender', 'malformed_answer'])(
    'fails closed for %s without resolving a target',
    async (variant) => {
      const { adapter, input, prepare } = harness();
      if (variant === 'agent_sender') input.claim.message.senderType = 'agent';
      else
        input.claim.message.metadata = {
          inboxReplyPermission: { interactionId: permission.interactionId },
        };
      expect(await adapter.submit(input)).toMatchObject({ kind: 'retry', reason: 'not_ready' });
      expect(edge.answer).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(edge.send).not.toHaveBeenCalled();
    }
  );
});

// Exercise the real send service at the durable acceptance boundary. The worker suite
// separately covers its browser route, D1 reservation, alarm and runtime transport.
describe('inbox reply delivery intent controls', () => {
  const attachment = {
    uploadId: 'reply-upload',
    filename: 'context.txt',
    size: 5,
    contentType: 'text/plain',
  };
  const authorized = {
    project: {},
    writer: {
      projectId: 'project',
      sessionId: 'chat',
      actorUserId: 'owner',
      ownerUserId: 'owner',
      role: 'owner',
      grantId: null,
    },
    wake: {
      allowed: true,
      mode: 'trusted_project',
      trigger: 'user_followup',
      sessionId: 'chat',
      actorUserId: 'owner',
      onBehalfOfUserId: 'owner',
      actorRole: 'owner',
      grantId: null,
      teammateInput: false,
    },
  } as AuthorizedSendChat;
  const inboxReply = {
    ref: 'ask:release',
    title: 'Release question',
    deliveryId: 'reply-delivery',
    beforeDelivery: vi.fn(async () => {}),
  };
  const env = {
    DURABLE_PROMPT_DELIVERY_ENABLED: 'true',
    MAILBOX_MESSAGE_MAX_LENGTH: '4096',
    R2: { head: vi.fn(async () => ({ size: 5 })) },
  } as unknown as Env;

  beforeEach(() => {
    chat.accept.mockResolvedValue({
      message: { id: 'reply-delivery' },
      transcriptMessageId: 'row',
    });
    chat.enrich.mockImplementation(async (message: string) => ({ enrichedMessage: message }));
  });

  it('keeps inbox attachments on the prompt path with their exact file context', async () => {
    await sendChat(
      env,
      'owner',
      'project',
      'chat',
      {
        content: 'Read this file',
        attachments: [attachment],
      },
      authorized,
      { inboxReply }
    );
    expect(chat.accept).toHaveBeenCalledOnce();
    expect(chat.accept).toHaveBeenCalledWith(
      env,
      'project',
      expect.objectContaining({
        deliveryIntent: 'queue',
        sourceKind: 'inbox_reply',
        deliveryContent: expect.stringContaining('/workspaces/.private/reply-upload/context.txt'),
        metadata: expect.objectContaining({ attachments: [attachment] }),
      })
    );
    expect(env.R2.head).toHaveBeenCalledWith('temp-uploads/owner/reply-upload/context.txt');
    expect(inboxReply.beforeDelivery).toHaveBeenCalledOnce();
  });

  it('bounds the enriched inbox payload including its header, while keeping display text short', async () => {
    const expanded = 'x'.repeat(3500);
    expect(expanded.length).toBeLessThan(4096);
    chat.enrich.mockResolvedValue({ enrichedMessage: expanded });
    await sendChat(
      env,
      'owner',
      'project',
      'chat',
      { content: '@reviewer please check' },
      authorized,
      { inboxReply }
    );
    expect(chat.accept).toHaveBeenCalledOnce();
    expect(chat.accept).toHaveBeenCalledWith(
      env,
      'project',
      expect.objectContaining({
        deliveryIntent: 'queue',
        sourceKind: 'inbox_reply',
        displayContent: '@reviewer please check',
        deliveryContent: expect.stringContaining(expanded),
      })
    );
    expect(chat.accept.mock.calls[0]![2].deliveryContent.length).toBeGreaterThan(4096);
  });

  it('steers a small text inbox reply with the reply header', async () => {
    await sendChat(env, 'owner', 'project', 'chat', { content: 'Please reconsider' }, authorized, {
      inboxReply,
    });
    expect(chat.accept).toHaveBeenCalledOnce();
    expect(chat.accept).toHaveBeenCalledWith(
      env,
      'project',
      expect.objectContaining({
        deliveryIntent: 'steer',
        sourceKind: 'inbox_reply',
        deliveryContent: expect.stringContaining('Reply message id: reply-delivery'),
      })
    );
  });

  it.each(['queue', 'steer'] as const)(
    'preserves ordinary non-inbox %s intent',
    async (deliveryIntent) => {
      await sendChat(
        env,
        'owner',
        'project',
        'chat',
        { content: 'Ordinary follow-up', deliveryIntent },
        authorized
      );
      expect(chat.accept).toHaveBeenCalledOnce();
      expect(chat.accept).toHaveBeenCalledWith(
        env,
        'project',
        expect.objectContaining({
          deliveryIntent,
          sourceKind: 'user_followup',
          deliveryContent: 'Ordinary follow-up',
        })
      );
      expect(inboxReply.beforeDelivery).not.toHaveBeenCalled();
    }
  );
});
