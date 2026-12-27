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
      '/api/projects/p1/invite-links',
      '/api/projects/p1/invite-links/link1/revoke',
      '/api/projects/%E0%A4%A',
    ]) {
      expect(redactRequestPath(path)).toBe(path);
    }
  });

  it('replaces an invite link secret and keeps the request action', () => {
    expect(redactRequestPath(`/api/projects/invite-links/${SEGMENT}/request`)).toBe(
      `/api/projects/invite-links/${REDACTED_PATH_SEGMENT}/request`
    );
    expect(redactRequestPath(`/api/projects/invite-links/${SEGMENT}`)).toBe(
      `/api/projects/invite-links/${REDACTED_PATH_SEGMENT}`
    );
  });

  // The router matches the decoded path, so a percent-encoded prefix still reaches the route.
  it('matches the path the router sees, not only its raw spelling', () => {
    expect(redactRequestPath(`/api/%62ootstrap/${SEGMENT}`)).toBe(
      `/api/bootstrap/${REDACTED_PATH_SEGMENT}`
    );
    expect(redactRequestPath(`/ai/%70roxy/${SEGMENT}/anthropic/v1/messages`)).toBe(
      `/ai/proxy/${REDACTED_PATH_SEGMENT}/anthropic/v1/messages`
    );
    expect(redactRequestPath(`/api/bootstrap//${SEGMENT}`)).toBe(
      `/api/bootstrap/${REDACTED_PATH_SEGMENT}`
    );
    expect(redactRequestPath(`//ai//proxy/${SEGMENT}`)).toBe(`/ai/proxy/${REDACTED_PATH_SEGMENT}`);
  });

  // Hono decodes each run of escapes on its own when the whole path will not decode, so one
  // malformed escape elsewhere in the path must not leave an encoded prefix unmatched.
  it('still matches the decoded prefix when the path also holds a malformed escape', () => {
    expect(redactRequestPath(`/api/%62ootstrap/${SEGMENT}%ZZ`)).toBe(
      `/api/bootstrap/${REDACTED_PATH_SEGMENT}`
    );
    expect(redactRequestPath(`/ai/%70roxy/${SEGMENT}/anthropic/%C3`)).toBe(
      `/ai/proxy/${REDACTED_PATH_SEGMENT}/anthropic/%C3`
    );
    expect(redactRequestPath('/api/other/%ZZ%62')).toBe('/api/other/%ZZ%62');
  });
});
