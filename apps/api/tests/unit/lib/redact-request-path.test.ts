import { describe, expect, it } from 'vitest';

import { REDACTED_PATH_SEGMENT, redactRequestPath } from '../../../src/lib/redact-request-path';

// A token-shaped segment built at runtime; no real credential.
const SEGMENT = ['eyJfixture', 'payloadpart', 'signaturepart'].join('.');

describe('redactRequestPath', () => {
  it('replaces the token segment of a model proxy path and keeps the rest', () => {
    expect(redactRequestPath(`/ai/proxy/${SEGMENT}/anthropic/v1/messages`)).toBe(
      `/ai/proxy/${REDACTED_PATH_SEGMENT}/anthropic/v1/messages`
    );
  });

  it('replaces a token segment with nothing after it', () => {
    expect(redactRequestPath(`/ai/proxy/${SEGMENT}`)).toBe(`/ai/proxy/${REDACTED_PATH_SEGMENT}`);
  });

  it('replaces the one-time bootstrap token', () => {
    expect(redactRequestPath(`/api/bootstrap/${SEGMENT}`)).toBe(
      `/api/bootstrap/${REDACTED_PATH_SEGMENT}`
    );
  });

  it('returns every other path unchanged', () => {
    for (const path of [
      '/api/projects/p1',
      '/ai/proxy',
      '/ai/proxy/',
      '/ai/v1/chat/completions',
      '/api/bootstrapping/x',
      '/x/ai/proxy/abc/y',
    ]) {
      expect(redactRequestPath(path)).toBe(path);
    }
  });
});
