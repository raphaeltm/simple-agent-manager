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
const siteRebuild = 'tests/service-bundle.test.ts';
export default defineConfig({
  test: {
    environment: 'node',
    projects: [
      {
        extends: true,
        test: {
          name: 'installer',
          include: ['tests/**/*.test.ts'],
          exclude: [siteRebuild],
          sequence: { groupOrder: 0 },
        },
      },
      // Runs after every other suite: it rebuilds site-static (service-artifact.mjs runs
      // build-scene.mjs, and Astro empties its output directory first), which other suites
      // read, such as brand-build.test.ts.
      {
        extends: true,
        test: { name: 'site-rebuild', include: [siteRebuild], sequence: { groupOrder: 1 } },
      },
      {
        extends: true,
        test: {
          name: 'service-bundle',
          include: serviceSuites,
          env: { SAM_SERVICE_UNDER_TEST: 'bundle' },
          sequence: { groupOrder: 0 },
        },
      },
    ],
  },
});
