import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildInstantSamMcpEntry } from '../../../src/services/mcp-connection-resolution';
import {
  buildSamToolsInternalMcpUrl,
  parseSamToolsInternalRequest,
  SAM_TOOLS_INTERNAL_HOST,
  SAM_TOOLS_INTERNAL_ORIGIN,
  SAM_TOOLS_LOCAL_ADDRESS_CAPABILITY,
} from '../../../src/services/sam-tools-internal-address';

// The VM agent's half is TestSamToolsInternalAddressMatchesTheSharedContract
// (packages/vm-agent/internal/server/sam_tools_internal_host_test.go).
it('delivers what the contract shared with the VM agent says', () => {
  const contract: unknown = JSON.parse(
    readFileSync(
      new URL('../../../../../tests/fixtures/sam-tools-internal-address-v1.json', import.meta.url),
      'utf8'
    )
  );
  const entry = buildInstantSamMcpEntry('agent-session-1');

  expect({
    host: SAM_TOOLS_INTERNAL_HOST,
    entryUrl: entry.url,
    standInToken: entry.token,
    capability: SAM_TOOLS_LOCAL_ADDRESS_CAPABILITY,
  }).toEqual(contract);
});

describe('buildSamToolsInternalMcpUrl', () => {
  it('builds the token-less internal address for a session', () => {
    expect(buildSamToolsInternalMcpUrl('01ABCSESSION')).toBe(
      'http://sam-tools.internal/s/01ABCSESSION/mcp'
    );
  });

  it('round-trips through the parser', () => {
    const url = buildSamToolsInternalMcpUrl('sess-123');
    const parsed = parseSamToolsInternalRequest(url);
    expect(parsed).toEqual({ agentSessionId: 'sess-123', upstreamPath: '/mcp' });
  });
});

describe('parseSamToolsInternalRequest', () => {
  it('parses a JSON-RPC MCP call to the /mcp upstream path', () => {
    expect(parseSamToolsInternalRequest(`${SAM_TOOLS_INTERNAL_ORIGIN}/s/abc/mcp`)).toEqual({
      agentSessionId: 'abc',
      upstreamPath: '/mcp',
    });
  });

  it('parses a webhook-claim redemption, preserving the sub-path', () => {
    expect(
      parseSamToolsInternalRequest(`${SAM_TOOLS_INTERNAL_ORIGIN}/s/abc/mcp/webhook-claims/claim-9`)
    ).toEqual({ agentSessionId: 'abc', upstreamPath: '/mcp/webhook-claims/claim-9' });
  });

  it('preserves a query string on the upstream path', () => {
    expect(parseSamToolsInternalRequest(`${SAM_TOOLS_INTERNAL_ORIGIN}/s/abc/mcp?x=1`)).toEqual({
      agentSessionId: 'abc',
      upstreamPath: '/mcp?x=1',
    });
  });

  it('decodes a percent-encoded session id', () => {
    const parsed = parseSamToolsInternalRequest(
      `${SAM_TOOLS_INTERNAL_ORIGIN}/s/${encodeURIComponent('sess/weird')}/mcp`
    );
    // The encoded slash keeps the session id in one path segment.
    expect(parsed).toEqual({ agentSessionId: 'sess/weird', upstreamPath: '/mcp' });
  });

  it('rejects a different (non-internal) host — the exact host is required, not a suffix', () => {
    expect(parseSamToolsInternalRequest('http://evil.internal/s/abc/mcp')).toBeNull();
    expect(parseSamToolsInternalRequest('http://notsam-tools.internal/s/abc/mcp')).toBeNull();
    expect(parseSamToolsInternalRequest('http://sam-tools.internal.evil.com/s/abc/mcp')).toBeNull();
  });

  it('rejects a crafted path that is not under /mcp (no arbitrary control-plane reach)', () => {
    expect(parseSamToolsInternalRequest(`${SAM_TOOLS_INTERNAL_ORIGIN}/s/abc/admin`)).toBeNull();
    expect(parseSamToolsInternalRequest(`${SAM_TOOLS_INTERNAL_ORIGIN}/s/abc/mcpx`)).toBeNull();
    expect(parseSamToolsInternalRequest(`${SAM_TOOLS_INTERNAL_ORIGIN}/mcp`)).toBeNull();
    expect(parseSamToolsInternalRequest(`${SAM_TOOLS_INTERNAL_ORIGIN}/s//mcp`)).toBeNull();
  });

  it('rejects an empty session id', () => {
    expect(parseSamToolsInternalRequest(`${SAM_TOOLS_INTERNAL_ORIGIN}/s/${'%20'}/mcp`)).toBeNull();
  });

  it('rejects a non-URL input', () => {
    expect(parseSamToolsInternalRequest('not a url')).toBeNull();
    expect(parseSamToolsInternalRequest('')).toBeNull();
  });

  it('exposes the exact shared host constant', () => {
    expect(SAM_TOOLS_INTERNAL_HOST).toBe('sam-tools.internal');
    expect(SAM_TOOLS_INTERNAL_ORIGIN).toBe('http://sam-tools.internal');
  });
});
