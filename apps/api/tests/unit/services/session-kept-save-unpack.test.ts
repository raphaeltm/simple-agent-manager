import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildUnpackScript } from '../../../src/services/session-kept-save-unpack';

const FIXTURE = new URL(
  '../../../../../packages/vm-agent/internal/server/testdata/kept-save-unpack-v1.sh',
  import.meta.url
);

describe('kept save unpack script', () => {
  // `TestKeptSaveUnpackScriptReadsRealCaptures` (packages/vm-agent/internal/server) runs this same
  // fixture against bundles the VM agent wrote. After changing the script, write its new text here.
  it('is the script the VM agent contract test runs', () => {
    const saveId = 'KEPTSAVEFIXTURE';
    const script = buildUnpackScript({
      saveId,
      baseCommit: null,
      home: { name: 'home.tar', sha256: null, parts: [`sam-kept-${saveId}-home.tar.0000`] },
      wip: {
        name: 'changes.bundle',
        sha256: null,
        parts: [`sam-kept-${saveId}-changes.bundle.0000`, `sam-kept-${saveId}-changes.bundle.0001`],
      },
    });
    expect(script).toBe(readFileSync(FIXTURE, 'utf8'));
  });

  it('never puts an unexpected ID or commit into the script', () => {
    const wip = { name: 'changes.bundle', sha256: null, parts: ['part'] };
    expect(() =>
      buildUnpackScript({ saveId: "x'; rm -rf ~; '", baseCommit: null, home: null, wip })
    ).toThrow('Unexpected save ID');
    expect(
      buildUnpackScript({ saveId: 'A1', baseCommit: '$(touch owned)', home: null, wip })
    ).not.toContain('touch owned');
  });
});
