import { afterEach, describe, expect, it, vi } from 'vitest';

import { log } from '../../src/logger';

// A compact-JWS-shaped value built at runtime; no real credential.
const JWT = ['eyJhbGciOiJSUzI1NiJ9', 'eyJ3b3Jrc3BhY2UiOiJ3MSJ9', 'c2lnbmF0dXJlLXBhcnQ'].join('.');

function captureInfo(details: Record<string, unknown>): Record<string, unknown> {
  const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  log.info('fixture_event', details);
  const line = [...spy.mock.calls, ...infoSpy.mock.calls].map((call) => String(call[0]))[0];
  return JSON.parse(line ?? '{}') as Record<string, unknown>;
}

afterEach(() => vi.restoreAllMocks());

describe('logger JWT redaction', () => {
  it('redacts a JWT inside a value under an innocuous key', () => {
    const entry = captureInfo({ url: `https://api.example.com/ai/proxy/${JWT}/v1/messages` });
    expect(entry.url).toBe('https://api.example.com/ai/proxy/[REDACTED]/v1/messages');
    expect(JSON.stringify(entry)).not.toContain(JWT.split('.')[2]);
  });

  it('leaves ordinary dotted values alone', () => {
    const entry = captureInfo({ version: '1.2.3', host: 'api.example.com', id: 'eyJ.short.x' });
    expect(entry).toEqual(
      expect.objectContaining({ version: '1.2.3', host: 'api.example.com', id: 'eyJ.short.x' })
    );
  });
});
