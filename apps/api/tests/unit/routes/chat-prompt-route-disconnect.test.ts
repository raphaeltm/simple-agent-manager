/**
 * A send that carries files waits for their copies, so it can outlast the tab that started it.
 * The prompt route hands the whole send to `waitUntil` as well as awaiting it, and a client
 * that goes away does not cancel it half-way.
 */
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { finishIfClientLeaves } from '../../../src/lib/wait-until';

const mocks = vi.hoisted(() => ({ sendChat: vi.fn(), authorizeSendChat: vi.fn() }));
vi.mock('../../../src/services/send-chat', () => ({
  sendChat: mocks.sendChat,
  authorizeSendChat: mocks.authorizeSendChat,
}));
vi.mock('../../../src/services/cli-operation-receipts', () => ({
  cliOperationReceipt: (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../../../src/middleware/auth', () => ({ getUserId: () => 'user-1' }));

const { registerChatPromptRoute } = await import('../../../src/routes/chat-prompt-route');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** An execution context that records what the request asked to be kept alive. */
function executionContext() {
  const kept: Promise<unknown>[] = [];
  return {
    kept,
    ctx: {
      waitUntil: (promise: Promise<unknown>) => void kept.push(promise),
      passThroughOnException: () => undefined,
      props: {},
    } as unknown as ExecutionContext,
  };
}

function post(ctx: ExecutionContext) {
  const app = new Hono<{ Bindings: Env }>();
  app.onError((error, c) => c.json({ error: error.message }, 500));
  const routes = new Hono<{ Bindings: Env }>();
  registerChatPromptRoute(routes);
  app.route('/api/projects/:projectId/sessions', routes);
  return app.request(
    '/api/projects/project-1/sessions/chat-1/prompt',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'With a file' }),
    },
    {} as Env,
    ctx
  );
}

describe('the prompt route and a client that goes away', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authorizeSendChat.mockResolvedValue({ writer: {}, wake: {} });
  });

  it('keeps the send alive until it has finished, and still answers with its result', async () => {
    const send = deferred<{ accepted: true }>();
    mocks.sendChat.mockReturnValue(send.promise);
    const { ctx, kept } = executionContext();

    const response = post(ctx);
    await vi.waitFor(() => expect(mocks.sendChat).toHaveBeenCalled());

    // Handed over while the send is still running, and not settled before it.
    expect(kept).toHaveLength(1);
    let settled = false;
    void kept[0]!.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    send.resolve({ accepted: true });
    expect((await response).status).toBe(202);
    await kept[0];
    expect(settled).toBe(true);
  });

  it('gives the caller the send’s error, and the kept work does not fail the request twice', async () => {
    const send = deferred<never>();
    mocks.sendChat.mockReturnValue(send.promise);
    const { ctx, kept } = executionContext();

    const response = post(ctx);
    await vi.waitFor(() => expect(mocks.sendChat).toHaveBeenCalled());
    send.reject(new Error('refused'));

    expect((await response).status).toBe(500);
    await expect(kept[0]).resolves.toBeUndefined();
  });
});

describe('finishIfClientLeaves', () => {
  it('returns the work itself where there is no execution context', async () => {
    const context = {
      get executionCtx(): never {
        throw new Error('This context has no ExecutionContext');
      },
    };

    await expect(finishIfClientLeaves(context, Promise.resolve('done'))).resolves.toBe('done');
    await expect(finishIfClientLeaves(context, Promise.reject(new Error('no')))).rejects.toThrow(
      'no'
    );
  });
});
