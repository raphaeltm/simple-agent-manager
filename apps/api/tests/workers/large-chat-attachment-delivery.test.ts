/** Real prompt route -> durable runner -> production adapter -> R2 -> streamed VM HTTP. */
import { buildVmPromptDeliveryCapabilitiesPath } from '@simple-agent-manager/shared';
import { resolveDurableExecutionConfig } from '@simple-agent-manager/project-data/internal/do/durable-execution-config';
import { claimDuePromptDeliveries } from '@simple-agent-manager/project-data/internal/do/prompt-delivery';
import { runPromptDeliveryClaim } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-runner';
import { env, runInDurableObject } from 'cloudflare:test';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { requireApproved, requireAuth } from '../../src/middleware/auth';
import { chatRoutes } from '../../src/routes/chat';
import { getNodeBackendBaseUrl } from '../../src/services/node-agent-readiness';
import { DefaultVmPromptDeliveryAdapter } from '../../src/services/vm-prompt-delivery-adapter';
import {
  acceptedPromptResponse,
  versionedPromptCapabilities,
} from '../helpers/vm-prompt-delivery-fixtures';
import { agentOnVm, runDueDelivery } from './helpers/provider-limit-restore';
import { seedSignedInUser } from './helpers/seed-d1';

const testEnv = env as unknown as Env;
const passthroughFetch = globalThis.fetch.bind(globalThis);
const FILE_BYTES = 50 * 1024 * 1024;
const SOURCE_CHUNK_BYTES = 64 * 1024;

afterEach(() => vi.restoreAllMocks());

describe('large chat attachments through durable delivery', () => {
  it('sends 50 MiB in bounded chunks before starting the agent once', async () => {
    const f = await agentOnVm('conversation');
    await testEnv.DATABASE.prepare("UPDATE projects SET repo_provider='artifacts' WHERE id=?")
      .bind(f.projectId)
      .run();
    const attachment = {
      uploadId: `large-${crypto.randomUUID()}`,
      filename: 'synthetic.bin',
      size: FILE_BYTES,
      contentType: 'application/octet-stream',
    };
    const { readable, writable } = new FixedLengthStream(FILE_BYTES);
    const writer = writable.getWriter();
    const writing = (async () => {
      for (let offset = 0; offset < FILE_BYTES; offset += SOURCE_CHUNK_BYTES) {
        await writer.write(
          new Uint8Array(Math.min(SOURCE_CHUNK_BYTES, FILE_BYTES - offset)).fill(7)
        );
      }
      await writer.close();
    })();
    await Promise.all([
      writing,
      testEnv.R2.put(
        `temp-uploads/${f.userId}/${attachment.uploadId}/${attachment.filename}`,
        readable,
        { httpMetadata: { contentType: attachment.contentType } }
      ),
    ]);

    const base = getNodeBackendBaseUrl(f.nodeId, testEnv);
    let sourceBytes = 0;
    let sourceBytesBeforeUpload = -1;
    const uploads: { bytes: number; maxChunk: number; first: string; tail: string }[] = [];
    const prompts: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      if (!request.url.startsWith(base)) return passthroughFetch(input, init);
      const url = new URL(request.url);
      if (url.pathname === buildVmPromptDeliveryCapabilitiesPath(f.workspaceId)) {
        return Response.json({
          ...versionedPromptCapabilities('large-runtime'),
          sessionRuntimeContract: { supported: true, version: 1 },
        });
      }
      if (url.pathname.endsWith('/files/upload')) {
        sourceBytesBeforeUpload = sourceBytes;
        let bytes = 0;
        let maxChunk = 0;
        let first = '';
        let tail = '';
        const reader = request.body!.getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          bytes += next.value.byteLength;
          maxChunk = Math.max(maxChunk, next.value.byteLength);
          if (first.length < 1024)
            first += new TextDecoder().decode(next.value.subarray(0, 1024 - first.length));
          tail = new TextDecoder().decode(next.value.slice(-128));
        }
        uploads.push({ bytes, maxChunk, first, tail });
        return Response.json({ ok: true });
      }
      const prompt = /\/agent-sessions\/([^/]+)\/prompt$/.exec(url.pathname);
      if (prompt) {
        expect(uploads).toHaveLength(1);
        const body = await request.json<{ deliveryId: string }>();
        prompts.push(body.deliveryId);
        return Response.json(
          acceptedPromptResponse(prompt[1]!, body.deliveryId, 'large-runtime', Date.now())
        );
      }
      return Response.json({ ok: true });
    });
    const app = new Hono<{ Bindings: Env }>();
    app.onError(handleAppError);
    app.use('/api/projects/*', requireAuth(), requireApproved());
    app.route('/api/projects/:projectId/sessions', chatRoutes);
    const cookie = await seedSignedInUser(f.userId);
    const response = await app.request(
      `/api/projects/${f.projectId}/sessions/${f.chatSessionId}/prompt`,
      {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: 'Report the exact size of the synthetic file.',
          attachments: [attachment],
        }),
      },
      testEnv
    );
    expect(response.status, await response.clone().text()).toBe(202);
    const result = await runInDurableObject(f.stub, async (instance, state) => {
      const objectEnv = (instance as unknown as { env: Env }).env;
      const r2 = new Proxy(objectEnv.R2, {
        get(bucket, key) {
          if (key === 'get')
            return async (...args: Parameters<R2Bucket['get']>) => {
              const object = await bucket.get(...args);
              if (!object || !('body' in object)) return object;
              const reader = object.body.getReader();
              const body = new ReadableStream<Uint8Array>({
                async pull(controller) {
                  const next = await reader.read();
                  if (next.done) {
                    controller.close();
                    return;
                  }
                  sourceBytes += next.value.byteLength;
                  controller.enqueue(next.value);
                },
                cancel: (reason) => reader.cancel(reason),
              });
              return { ...object, body };
            };
          const value = Reflect.get(bucket, key);
          return typeof value === 'function' ? value.bind(bucket) : value;
        },
      });
      const adapterEnv = { ...objectEnv, R2: r2 };
      const config = resolveDurableExecutionConfig({});
      const [claim] = claimDuePromptDeliveries(state.storage.sql, config);
      expect(claim).toBeDefined();
      return runPromptDeliveryClaim(
        state.storage.sql,
        adapterEnv,
        config,
        claim!,
        new DefaultVmPromptDeliveryAdapter(adapterEnv),
        {
          projectId: f.projectId,
          recalculateAlarm: async () => undefined,
          broadcastEvent: () => undefined,
          armIdleCleanup: () => undefined,
          nudgeDeliveries: () => 0,
          scheduleSummarySync: () => undefined,
        }
      );
    });
    expect(result).toMatchObject({ kind: 'accepted' });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.bytes).toBeGreaterThan(FILE_BYTES);
    // Outbound chunks alone cannot detect eager buffering: native FormData chunks its whole-file Blob.
    // The source must still be mostly unread when the upload transport starts.
    expect(sourceBytesBeforeUpload).toBeLessThanOrEqual(128 * 1024);
    expect(uploads[0]!.maxChunk).toBeLessThanOrEqual(128 * 1024);
    expect(uploads[0]!.first).toContain(`/workspaces/.private/${attachment.uploadId}`);
    expect(uploads[0]!.first).toContain('filename="synthetic.bin"');
    expect(uploads[0]!.tail).toMatch(/--(?:\r\n)?$/);
    expect(prompts).toHaveLength(1);
    expect(await runDueDelivery(f)).toBeNull();
  }, 120_000);
});
