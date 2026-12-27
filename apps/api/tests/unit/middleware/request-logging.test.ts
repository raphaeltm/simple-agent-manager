import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { requestLoggingMiddleware } from '../../../src/middleware/request-logging';

describe('requestLoggingMiddleware', () => {
  it('does not emit a request event for the tail-worker ingest path', async () => {
    const info = vi.fn();
    const app = new Hono();
    app.use('*', requestLoggingMiddleware({ info }));
    app.post('/api/admin/observability/logs/ingest', (c) => c.json({ subscribers: 0 }));

    const response = await app.request('/api/admin/observability/logs/ingest', { method: 'POST' });

    expect(response.status).toBe(200);
    expect(info).not.toHaveBeenCalled();
  });

  it('preserves structured logging for every other request path', async () => {
    const info = vi.fn();
    const app = new Hono();
    app.use('*', requestLoggingMiddleware({ info }));
    app.get('/api/projects', (c) => c.json({ ok: true }, 201));

    await app.request('/api/projects');

    expect(info).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith(
      'http.request',
      expect.objectContaining({ method: 'GET', path: '/api/projects', status: 201 })
    );
  });
  it('logs a model proxy path with its token segment redacted', async () => {
    const info = vi.fn();
    const app = new Hono();
    app.use('*', requestLoggingMiddleware({ info }));
    app.post('/ai/proxy/:wstoken/anthropic/v1/messages', (c) => c.json({ ok: true }));
    const token = ['eyJfixture', 'payloadpart', 'signaturepart'].join('.');

    await app.request(`/ai/proxy/${token}/anthropic/v1/messages`, { method: 'POST' });

    expect(info).toHaveBeenCalledOnce();
    expect(info.mock.calls[0][1]).toEqual(
      expect.objectContaining({ path: '/ai/proxy/[REDACTED]/anthropic/v1/messages' })
    );
    expect(JSON.stringify(info.mock.calls)).not.toContain(token);
  });
});
