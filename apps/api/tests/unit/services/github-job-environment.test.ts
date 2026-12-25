import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildGitHubJobEnvironment } from '../../../src/services/github-job-environment';

describe('buildGitHubJobEnvironment', () => {
  it('returns exactly what the VM agent contract test runs real gh and git with', () => {
    const fixture: unknown = JSON.parse(
      readFileSync(
        new URL(
          '../../../../../packages/vm-agent/internal/server/testdata/github_job_env.json',
          import.meta.url
        ),
        'utf8'
      )
    );
    const { secrets, env } = buildGitHubJobEnvironment('synthetic-job-token');
    expect({ secretNames: secrets.map((item) => item.key), managedEnv: secrets, env }).toEqual(
      fixture
    );
  });

  it('keeps git settings the job already passes', () => {
    const own = "'core.pager=cat'";
    const added = buildGitHubJobEnvironment('synthetic-job-token').env.GIT_CONFIG_PARAMETERS;
    expect(buildGitHubJobEnvironment('synthetic-job-token', own).env.GIT_CONFIG_PARAMETERS).toBe(
      `${own} ${added}`
    );
  });
});
