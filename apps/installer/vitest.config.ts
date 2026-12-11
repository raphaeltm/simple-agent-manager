import { defineConfig } from 'vitest/config';

// The service behaviour suites also run against the bundled module provision.ts uploads.
const serviceSuites = [
  'tests/agent-api.test.ts',
  'tests/agent-queue.test.ts',
  'tests/builder.test.ts',
  'tests/internal-repo.test.ts',
  'tests/maintenance.test.ts',
  'tests/maintenance-jobs.test.ts',
  'tests/maintenance-worker.test.ts',
  'tests/self-update.test.ts',
  'tests/staging-mode.test.ts',
];
export default defineConfig({
  test: {
    environment: 'node',
    projects: [
      { extends: true, test: { name: 'installer', include: ['tests/**/*.test.ts'] } },
      {
        extends: true,
        test: {
          name: 'service-bundle',
          include: serviceSuites,
          env: { SAM_SERVICE_UNDER_TEST: 'bundle' },
        },
      },
    ],
  },
});
