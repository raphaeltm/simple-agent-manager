import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

function apiSrc(path: string) {
  return readFileSync(resolve(process.cwd(), 'src', path), 'utf8');
}

describe('skill submit path source contracts', () => {
  it('user task submit resolves skill/profile settings and persists skill metadata', () => {
    const submit = [
      apiSrc('services/submit-task-implementation.ts'),
      apiSrc('services/submit-vm-task.ts'),
    ].join('\n');
    const placementResolver = apiSrc('services/placement-resolver.ts');
    expect(submit).toContain('resolveSkillProfile');
    expect(submit).toContain('body.skillId');
    expect(submit).toContain('resolveTaskStartPlacement');
    expect(submit).toContain(
      'skill: resolvedProfile?.skillId ? resolvedProfile.resourceRequirementsJson : null'
    );
    expect(placementResolver).toContain('skillId: profile?.skillId ?? undefined');
    expect(submit).toContain('skillId: resolvedProfile?.skillId ?? null');
    expect(submit).toContain('skillHint: body.skillId ?? null');
  });

  // Trigger skill propagation is exercised through real D1 in trigger-submit-capacity-pools.test.ts.

  // SAM/MCP dispatch and retry skill propagation now use real entry points and
  // SQLite in routes/mcp-dispatch-run-overrides.test.ts, avoiding source-layout contracts.
});
