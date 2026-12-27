/**
 * MCP Token Sliding Window — Behavioral Tests
 *
 * Tests for the sliding window refresh mechanism that keeps MCP tokens alive
 * while agents are actively using them, with a hard max lifetime cap.
 *
 * See: apps/api/src/services/mcp-token.ts
 */
import {
  DEFAULT_MCP_TOKEN_MAX_LIFETIME_SECONDS,
  DEFAULT_MCP_TOKEN_TTL_SECONDS,
} from '@simple-agent-manager/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { McpTokenData, McpTokenEnv } from '../../../src/services/mcp-token';

const mockKV = {
  put: vi.fn().mockResolvedValue(undefined),
  get: vi.fn(),
  delete: vi.fn().mockResolvedValue(undefined),
};

const kv = mockKV as unknown as KVNamespace;

function makeTokenData(overrides: Partial<McpTokenData> = {}): McpTokenData {
  return {
    taskId: 'task-1',
    projectId: 'proj-1',
    userId: 'user-1',
    workspaceId: 'ws-1',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('MCP Token Sliding Window', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-12T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('getMcpTokenMaxLifetime', () => {
    it('returns default when no env provided', async () => {
      const { getMcpTokenMaxLifetime } = await import('../../../src/services/mcp-token');
      expect(getMcpTokenMaxLifetime()).toBe(DEFAULT_MCP_TOKEN_MAX_LIFETIME_SECONDS);
    });

    it('returns configured value from env', async () => {
      const { getMcpTokenMaxLifetime } = await import('../../../src/services/mcp-token');
      expect(getMcpTokenMaxLifetime({ MCP_TOKEN_MAX_LIFETIME_SECONDS: '43200' })).toBe(43200);
    });

    it('returns default for invalid env value', async () => {
      const { getMcpTokenMaxLifetime } = await import('../../../src/services/mcp-token');
      expect(getMcpTokenMaxLifetime({ MCP_TOKEN_MAX_LIFETIME_SECONDS: 'invalid' })).toBe(
        DEFAULT_MCP_TOKEN_MAX_LIFETIME_SECONDS
      );
    });
  });

  describe('sliding window refresh', () => {
    it('does NOT refresh KV when less than 50% of TTL has elapsed', async () => {
      const { validateMcpToken } = await import('../../../src/services/mcp-token');
      const now = new Date('2026-05-12T12:00:00Z');
      const data = makeTokenData({ createdAt: now.toISOString() });
      mockKV.get.mockResolvedValue(data);

      // Advance 1 hour (12.5% of 8h TTL — well under 50%)
      vi.setSystemTime(new Date('2026-05-12T13:00:00Z'));

      const result = await validateMcpToken(kv, 'test-token');
      expect(result).toEqual(data);
      // Should NOT write back to KV (throttled)
      expect(mockKV.put).not.toHaveBeenCalled();
    });

    it('refreshes KV when more than 50% of TTL has elapsed', async () => {
      const { validateMcpToken } = await import('../../../src/services/mcp-token');
      const createdAt = new Date('2026-05-12T12:00:00Z');
      const data = makeTokenData({ createdAt: createdAt.toISOString() });
      mockKV.get.mockResolvedValue(data);

      // Advance 5 hours (62.5% of 8h TTL — over 50% threshold)
      vi.setSystemTime(new Date('2026-05-12T17:00:00Z'));

      const result = await validateMcpToken(kv, 'test-token');
      // Should return updated data with lastRefreshedAt set
      expect(result).toEqual({ ...data, lastRefreshedAt: '2026-05-12T17:00:00.000Z' });
      // Should write back to KV with refreshed TTL
      expect(mockKV.put).toHaveBeenCalledTimes(1);
      const [key, value, opts] = mockKV.put.mock.calls[0] as [
        string,
        string,
        { expirationTtl: number },
      ];
      expect(key).toBe('mcp:test-token');
      const parsed = JSON.parse(value) as McpTokenData;
      expect(parsed.lastRefreshedAt).toBe('2026-05-12T17:00:00.000Z');
      expect(opts.expirationTtl).toBe(DEFAULT_MCP_TOKEN_TTL_SECONDS);
    });

    it('uses lastRefreshedAt for throttle calculation when present', async () => {
      const { validateMcpToken } = await import('../../../src/services/mcp-token');
      const createdAt = new Date('2026-05-12T08:00:00Z');
      const lastRefreshed = new Date('2026-05-12T14:00:00Z');
      const data = makeTokenData({
        createdAt: createdAt.toISOString(),
        lastRefreshedAt: lastRefreshed.toISOString(),
      });
      mockKV.get.mockResolvedValue(data);

      // 2 hours after last refresh (25% of 8h TTL — under 50%)
      vi.setSystemTime(new Date('2026-05-12T16:00:00Z'));

      await validateMcpToken(kv, 'test-token');
      expect(mockKV.put).not.toHaveBeenCalled();

      // Now 5 hours after last refresh (over 50%)
      vi.setSystemTime(new Date('2026-05-12T19:00:00Z'));
      mockKV.get.mockResolvedValue(data);
      vi.clearAllMocks();

      await validateMcpToken(kv, 'test-token');
      expect(mockKV.put).toHaveBeenCalledTimes(1);
    });
  });

  describe('max lifetime cap', () => {
    it('rejects tokens older than max lifetime', async () => {
      const { validateMcpToken } = await import('../../../src/services/mcp-token');
      // Created 25 hours ago (over 24h default max)
      const createdAt = new Date('2026-05-11T11:00:00Z');
      const data = makeTokenData({ createdAt: createdAt.toISOString() });
      mockKV.get.mockResolvedValue(data);

      vi.setSystemTime(new Date('2026-05-12T12:00:00Z'));

      const result = await validateMcpToken(kv, 'old-token');
      expect(result).toBeNull();
      // Should revoke the expired token
      expect(mockKV.delete).toHaveBeenCalledWith('mcp:old-token');
    });

    it('accepts tokens just under max lifetime', async () => {
      const { validateMcpToken } = await import('../../../src/services/mcp-token');
      // Created 23 hours ago (under 24h max)
      const createdAt = new Date('2026-05-11T13:00:00Z');
      const data = makeTokenData({ createdAt: createdAt.toISOString() });
      mockKV.get.mockResolvedValue(data);

      vi.setSystemTime(new Date('2026-05-12T12:00:00Z'));

      const result = await validateMcpToken(kv, 'valid-token');
      // Token is accepted (not null) — 23h old triggers a sliding refresh
      // so the returned data includes lastRefreshedAt
      expect(result).not.toBeNull();
      expect(result!.taskId).toBe(data.taskId);
      expect(result!.createdAt).toBe(data.createdAt);
    });

    it('caps refreshed TTL to remaining max lifetime', async () => {
      const { validateMcpToken } = await import('../../../src/services/mcp-token');
      // Created 20 hours ago — 4 hours remaining before max lifetime
      const createdAt = new Date('2026-05-11T16:00:00Z');
      const data = makeTokenData({ createdAt: createdAt.toISOString() });
      mockKV.get.mockResolvedValue(data);

      vi.setSystemTime(new Date('2026-05-12T12:00:00Z'));

      await validateMcpToken(kv, 'near-max-token');
      // Should refresh since >50% of TTL elapsed since creation
      expect(mockKV.put).toHaveBeenCalledTimes(1);
      const [, , opts] = mockKV.put.mock.calls[0] as [string, string, { expirationTtl: number }];
      // Remaining max lifetime is ~4h = 14400s, which is less than 8h TTL
      expect(opts.expirationTtl).toBeLessThanOrEqual(14400);
      expect(opts.expirationTtl).toBeGreaterThan(0);
    });

    it('keeps the current expiry instead of writing a TTL KV would refuse near the hard lifetime', async () => {
      const { validateMcpToken } = await import('../../../src/services/mcp-token');
      // 30 seconds before the 24h cap: KV refuses an expirationTtl under 60.
      const data = makeTokenData({ createdAt: '2026-05-11T12:00:30Z' });
      mockKV.get.mockResolvedValue(data);

      expect(await validateMcpToken(kv, 'last-minute-token')).toMatchObject({ taskId: 'task-1' });
      expect(mockKV.put).not.toHaveBeenCalled();
    });

    it('still refreshes 90 seconds before the hard lifetime (control)', async () => {
      const { validateMcpToken } = await import('../../../src/services/mcp-token');
      mockKV.get.mockResolvedValue(makeTokenData({ createdAt: '2026-05-11T12:01:30Z' }));

      await validateMcpToken(kv, 'ninety-seconds-left');
      const [, , opts] = mockKV.put.mock.calls[0] as [string, string, { expirationTtl: number }];
      expect(opts.expirationTtl).toBe(90);
    });

    it('respects custom max lifetime from env', async () => {
      const { validateMcpToken } = await import('../../../src/services/mcp-token');
      // Created 5 hours ago
      const createdAt = new Date('2026-05-12T07:00:00Z');
      const data = makeTokenData({ createdAt: createdAt.toISOString() });
      mockKV.get.mockResolvedValue(data);

      vi.setSystemTime(new Date('2026-05-12T12:00:00Z'));

      // Custom max lifetime of 4 hours — token should be rejected
      const env: McpTokenEnv = { MCP_TOKEN_MAX_LIFETIME_SECONDS: '14400' };
      const result = await validateMcpToken(kv, 'short-lived', env);
      expect(result).toBeNull();
      expect(mockKV.delete).toHaveBeenCalledWith('mcp:short-lived');
    });
  });

  describe('fail-closed on malformed createdAt', () => {
    it('revokes token with NaN createdAt', async () => {
      const { validateMcpToken } = await import('../../../src/services/mcp-token');
      const data = makeTokenData({ createdAt: 'not-a-date' });
      mockKV.get.mockResolvedValue(data);

      const result = await validateMcpToken(kv, 'bad-token');
      expect(result).toBeNull();
      expect(mockKV.delete).toHaveBeenCalledWith('mcp:bad-token');
    });

    it('revokes token with empty createdAt', async () => {
      const { validateMcpToken } = await import('../../../src/services/mcp-token');
      const data = makeTokenData({ createdAt: '' });
      mockKV.get.mockResolvedValue(data);

      const result = await validateMcpToken(kv, 'empty-date');
      expect(result).toBeNull();
      expect(mockKV.delete).toHaveBeenCalledWith('mcp:empty-date');
    });
  });

  describe('refusal logging', () => {
    it('a refusal stays a refusal when the refusal log itself throws', async () => {
      const { log } = await import('../../../src/lib/logger');
      const { readMcpToken } = await import('../../../src/services/mcp-token');
      vi.spyOn(log, 'info').mockImplementation(() => {
        throw new Error('log sink down');
      });
      mockKV.get.mockResolvedValue(null);
      await expect(readMcpToken(kv, 'never-issued')).resolves.toBeNull();
    });

    function refusals(info: ReturnType<typeof vi.spyOn>) {
      return info.mock.calls.filter(([event]) => event === 'mcp_token.refused');
    }

    it('logs a max-lifetime expiry with the token age, and never the token', async () => {
      const { log } = await import('../../../src/lib/logger');
      const { readMcpToken } = await import('../../../src/services/mcp-token');
      const info = vi.spyOn(log, 'info');
      mockKV.get.mockResolvedValue(
        makeTokenData({ createdAt: '2026-05-11T11:00:00Z', agentSessionId: 'agent-1' })
      );

      expect(await readMcpToken(kv, 'expired-token-value')).toBeNull();
      const [[, details]] = refusals(info);
      expect(details).toMatchObject({
        reason: 'max_lifetime',
        workspaceId: 'ws-1',
        agentSessionId: 'agent-1',
        ageSeconds: 25 * 3600,
        tokenFingerprint: expect.stringMatching(/^[0-9a-f]{12}$/),
      });
      expect(JSON.stringify(info.mock.calls)).not.toContain('expired-token-value');
    });

    it('logs a missing token', async () => {
      const { log } = await import('../../../src/lib/logger');
      const { readMcpToken } = await import('../../../src/services/mcp-token');
      const info = vi.spyOn(log, 'info');
      mockKV.get.mockResolvedValue(null);

      expect(await readMcpToken(kv, 'unknown-token')).toBeNull();
      expect(refusals(info)[0]?.[1]).toMatchObject({ reason: 'missing', workspaceId: null });
    });

    it('logs a superseded token and does not delete its marker', async () => {
      const { log } = await import('../../../src/lib/logger');
      const { readMcpToken } = await import('../../../src/services/mcp-token');
      const info = vi.spyOn(log, 'info');
      mockKV.get.mockResolvedValue(
        makeTokenData({
          supersededBy: {
            successorToken: 'successor-token-value',
            successorCallbackGeneration: 'gen-b',
            supersededAt: '2026-05-12T11:59:00Z',
          },
        })
      );

      expect(await readMcpToken(kv, 'old-token')).toBeNull();
      expect(refusals(info)[0]?.[1]).toMatchObject({
        reason: 'superseded',
        supersededAt: '2026-05-12T11:59:00Z',
      });
      expect(mockKV.delete).not.toHaveBeenCalled();
      expect(JSON.stringify(info.mock.calls)).not.toContain('successor-token-value');
    });

    it('logs nothing for an active token (control)', async () => {
      const { log } = await import('../../../src/lib/logger');
      const { readMcpToken } = await import('../../../src/services/mcp-token');
      const info = vi.spyOn(log, 'info');
      mockKV.get.mockResolvedValue(makeTokenData());

      expect(await readMcpToken(kv, 'live-token')).not.toBeNull();
      expect(refusals(info)).toHaveLength(0);
    });
  });
});
