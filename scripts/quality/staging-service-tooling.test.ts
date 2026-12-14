// Runs the node:test suites of the agent-side staging-service tooling
// (scripts/deploy/staging-service.mjs, check-staging-do-migrations.mjs, staging-migration-guard.mjs) in CI, through
// `pnpm quality:scripts:test` (the Validate Deploy Scripts job).
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

it('runs the staging-service and Durable Object migration check tests', () => {
  expect(() =>
    execFileSync(
      process.execPath,
      [
        '--test',
        fileURLToPath(new URL('../deploy/staging-service.test.mjs', import.meta.url)),
        fileURLToPath(new URL('../deploy/check-staging-do-migrations.test.mjs', import.meta.url)),
        fileURLToPath(new URL('../deploy/staging-migration-guard.test.mjs', import.meta.url)),
      ],
      { stdio: 'pipe' }
    )
  ).not.toThrow();
}, 60_000);
