/**
 * A sealed self-host box keeps a secret after its secrets.env line is deleted, so the SAM tools
 * request window must be checked on what the Worker will run with, before anything is sealed.
 * Migration 0288 fixes the activation window at 60 seconds; any other window fails every SAM
 * tool call, and the activation record cannot be changed.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureKeyServiceFiles, keyServiceSettings, listBundles, bundleStoreFor } from './key-service.js';
import { resolveSealedSecrets } from './key-seal.js';

// Stands for an older SAM that sealed the value before this check existed.
const guard = vi.hoisted(() => ({ olderSam: false }));
vi.mock('../deploy/mcp-rate-window-guard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../deploy/mcp-rate-window-guard.js')>();
  return {
    ...actual,
    assertMcpRateWindowMatchesActivation: (vars: Readonly<Record<string, unknown>> | undefined) => {
      if (!guard.olderSam) actual.assertMcpRateWindowMatchesActivation(vars);
    },
  };
});

const uid = String(process.getuid?.() ?? 0);
let state: string;

async function seal(operatorSecrets: Record<string, string>, unset?: string[]) {
  // Bundles are ordered by createdAt (ms); space seals as the other bundle tests do.
  await new Promise((done) => setTimeout(done, 5));
  const settings = keyServiceSettings({ SAM_KEY_PROVIDER: 'file', SAM_KEY_AGENT_UID: uid }, state);
  if (!settings) throw new Error('key service off');
  await ensureKeyServiceFiles(settings);
  return resolveSealedSecrets({
    settings,
    stateDir: state,
    mode: 'init',
    platformKeysFile: null,
    operatorSecrets,
    unset,
  });
}

const bundleCount = async () => (await listBundles(bundleStoreFor(state))).length;

beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), 'sam-mcp-window-'));
  guard.olderSam = false;
});

describe('sealed SAM tools request window', () => {
  it('refuses a window in secrets.env and seals nothing', async () => {
    await seal({ OTHER: 'x' });
    const before = await bundleCount();
    await expect(seal({ OTHER: 'x', MCP_RATE_LIMIT_WINDOW_SECONDS: '30' })).rejects.toThrow(
      /MCP_RATE_LIMIT_WINDOW_SECONDS=30 differs/
    );
    expect(await bundleCount()).toBe(before);
  });

  it('refuses a window an older bundle still holds after the line is deleted, until --unset', async () => {
    guard.olderSam = true;
    const old = await seal({ OTHER: 'x', MCP_RATE_LIMIT_WINDOW_SECONDS: '30' });
    expect(old.secrets.MCP_RATE_LIMIT_WINDOW_SECONDS).toBe('30');
    guard.olderSam = false;

    // The operator deletes the line, as the refusal says. The bundle still holds 30.
    await expect(seal({ OTHER: 'x' })).rejects.toThrow(
      /MCP_RATE_LIMIT_WINDOW_SECONDS=30 differs[\s\S]*pnpm selfhost:deploy --unset MCP_RATE_LIMIT_WINDOW_SECONDS/
    );

    // --unset removes it, and the deploy goes ahead with the default window.
    const fixed = await seal({ OTHER: 'x' }, ['MCP_RATE_LIMIT_WINDOW_SECONDS']);
    expect(fixed.sealed).toBe(true);
    expect(fixed.secrets).not.toHaveProperty('MCP_RATE_LIMIT_WINDOW_SECONDS');
    expect(fixed.secrets.OTHER).toBe('x');
  });

  it('accepts a sealed window of 60', async () => {
    const r = await seal({ MCP_RATE_LIMIT_WINDOW_SECONDS: '60' });
    expect(r.secrets.MCP_RATE_LIMIT_WINDOW_SECONDS).toBe('60');
  });
});
