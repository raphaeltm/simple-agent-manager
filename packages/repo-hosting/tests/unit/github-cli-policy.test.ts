import type { GitHubCliPolicy } from '@simple-agent-manager/shared';
import { describe, expect, it } from 'vitest';

import {
  GitHubCliPolicyError,
  parseGitHubCliPolicyJson,
  readOnlyGitHubPermissions,
  resolveProfileGitHubTokenOptions,
  toInstallationTokenOptions,
} from '../../src/github-cli-policy';

function makePolicy(overrides: Partial<GitHubCliPolicy> = {}): GitHubCliPolicy {
  return {
    mode: 'custom',
    repositoryScope: 'project',
    permissions: {
      contents: 'write',
      pullRequests: 'write',
      issues: 'none',
      actions: 'none',
      packages: 'none',
    },
    ...overrides,
  };
}

function makeFakeDb(...queryResults: unknown[][]) {
  const rows = [...queryResults];
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => rows.shift() ?? [],
        }),
      }),
    }),
  };
}

const DEFAULT_INPUT = {
  profileId: 'profile-release',
  projectId: 'project-1',
  userId: 'user-1',
  githubRepoId: 12345,
} as const;

describe('GitHub CLI policy token options', () => {
  it('keeps inherited profiles on the existing full-installation token path', () => {
    const policy = makePolicy({ mode: 'inherit' });
    expect(toInstallationTokenOptions(policy, 123)).toBeNull();
  });

  it('converts custom profile policy into repository-scoped GitHub permissions', () => {
    const policy = makePolicy({
      permissions: {
        contents: 'write',
        pullRequests: 'write',
        issues: 'none',
        actions: 'read',
        packages: 'none',
      },
    });

    expect(toInstallationTokenOptions(policy, 987654)).toEqual({
      repositoryIds: [987654],
      permissions: {
        contents: 'write',
        pull_requests: 'write',
        actions: 'read',
      },
    });
  });

  it('fails closed when project-scoped custom policy cannot resolve a GitHub repo id', () => {
    const policy = makePolicy({
      permissions: {
        contents: 'read',
        pullRequests: 'none',
        issues: 'read',
        actions: 'none',
        packages: 'write',
      },
    });

    expect(() => toInstallationTokenOptions(policy, null)).toThrow(GitHubCliPolicyError);
  });

  it('resolves the policy of a profile into token options', async () => {
    const policy = makePolicy({
      permissions: {
        contents: 'read',
        pullRequests: 'write',
        issues: 'none',
        actions: 'none',
        packages: 'none',
      },
    });
    const db = makeFakeDb([{ githubCliPolicy: JSON.stringify(policy) }]);

    await expect(resolveProfileGitHubTokenOptions(db as never, DEFAULT_INPUT)).resolves.toEqual({
      repositoryIds: [12345],
      permissions: {
        contents: 'read',
        pull_requests: 'write',
      },
    });
  });

  it('returns null when the run has no profile', async () => {
    const db = makeFakeDb([{ githubCliPolicy: JSON.stringify(makePolicy()) }]);

    await expect(
      resolveProfileGitHubTokenOptions(db as never, { ...DEFAULT_INPUT, profileId: null })
    ).resolves.toBeNull();
  });

  it('fails closed when a profile stores invalid policy JSON', async () => {
    const db = makeFakeDb([{ githubCliPolicy: '{invalid' }]);

    await expect(resolveProfileGitHubTokenOptions(db as never, DEFAULT_INPUT)).rejects.toThrow(
      GitHubCliPolicyError
    );
  });

  it('fails closed when a profile stores an "inherit" policy', async () => {
    // serializeGitHubCliPolicy() in agent-profiles.ts never persists an
    // 'inherit' policy (it stores NULL instead) — a stored 'inherit' policy
    // is corrupted/legacy data, and this path must still fail closed rather
    // than silently falling back to full installation-token access.
    const db = makeFakeDb([{ githubCliPolicy: JSON.stringify(makePolicy({ mode: 'inherit' })) }]);

    await expect(resolveProfileGitHubTokenOptions(db as never, DEFAULT_INPUT)).rejects.toThrow(
      GitHubCliPolicyError
    );
  });

  it('fails closed when a stored custom policy has an out-of-range permission value', async () => {
    // The pre-existing hand-written checks never validated pullRequests/
    // issues/actions/packages individually — only `contents`. The shared
    // schema now validates all five, matching the write-time contract in
    // apps/api/src/schemas/agent-profiles.ts (the only writer of this
    // column), so this can only reject data no legitimate write could have
    // produced.
    const db = makeFakeDb([
      {
        githubCliPolicy: JSON.stringify({
          mode: 'custom',
          repositoryScope: 'project',
          permissions: {
            contents: 'write',
            pullRequests: 'not-a-real-level',
            issues: 'none',
            actions: 'none',
            packages: 'none',
          },
        }),
      },
    ]);

    await expect(resolveProfileGitHubTokenOptions(db as never, DEFAULT_INPUT)).rejects.toThrow(
      GitHubCliPolicyError
    );
  });
});

describe('readOnlyGitHubPermissions', () => {
  const granted = {
    contents: 'write',
    checks: 'read',
    metadata: 'read',
    pull_requests: 'write',
    workflows: 'write',
    profile: 'write',
  };

  it('lowers everything granted to read and omits permissions that have no read level', () => {
    expect(readOnlyGitHubPermissions(granted, undefined)).toEqual({
      checks: 'read',
      contents: 'read',
      metadata: 'read',
      pull_requests: 'read',
    });
  });

  it('never adds a permission the profile withholds or the App was not granted', () => {
    expect(readOnlyGitHubPermissions(granted, { contents: 'write', packages: 'read' })).toEqual({
      contents: 'read',
      metadata: 'read',
    });
  });
});

describe('parseGitHubCliPolicyJson', () => {
  it('parses a valid custom policy', () => {
    const policy = makePolicy();
    expect(parseGitHubCliPolicyJson(JSON.stringify(policy))).toEqual({
      kind: 'ok',
      policy,
    });
  });

  it('parses a valid inherit policy', () => {
    const policy = makePolicy({ mode: 'inherit' });
    expect(parseGitHubCliPolicyJson(JSON.stringify(policy))).toEqual({
      kind: 'ok',
      policy,
    });
  });

  it('reports invalid_json for malformed JSON without throwing', () => {
    const result = parseGitHubCliPolicyJson('{not-valid');
    expect(result.kind).toBe('invalid_json');
    expect(result).toMatchObject({ kind: 'invalid_json', error: expect.any(String) });
  });

  it('reports invalid_shape for well-formed JSON that does not match the policy shape', () => {
    expect(parseGitHubCliPolicyJson('{}')).toEqual({ kind: 'invalid_shape' });
    expect(parseGitHubCliPolicyJson('42')).toEqual({ kind: 'invalid_shape' });
    expect(
      parseGitHubCliPolicyJson(
        JSON.stringify({ mode: 'custom', repositoryScope: 'other-scope', permissions: {} })
      )
    ).toEqual({ kind: 'invalid_shape' });
  });
});
