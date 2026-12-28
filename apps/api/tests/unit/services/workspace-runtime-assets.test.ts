import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  decrypt: vi.fn(),
}));

vi.mock('../../../src/services/encryption', () => ({
  decrypt: mocks.decrypt,
}));

import {
  getSecretExecutionEnv,
  getWorkspaceRuntimeAssets,
} from '../../../src/services/workspace-runtime-assets';

function makeDbWithLimitAwareness(rowsBySelect: unknown[][]) {
  let selectCall = 0;
  return {
    select: vi.fn(() => {
      const rows = rowsBySelect[selectCall] ?? [];
      selectCall += 1;
      const whereResult = Promise.resolve(rows) as Promise<unknown[]> & {
        limit: ReturnType<typeof vi.fn>;
        orderBy: ReturnType<typeof vi.fn>;
      };
      whereResult.limit = vi.fn().mockResolvedValue(rows);
      // The task lookup orders newest-first before its limit.
      whereResult.orderBy = vi.fn().mockReturnValue({ limit: whereResult.limit });
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue(whereResult),
        }),
      };
    }),
  };
}

describe('workspace runtime asset resolver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.decrypt.mockResolvedValue('decrypted-secret');
  });

  it('returns project-only runtime assets for a workspace without profile or skill context', async () => {
    const db = makeDbWithLimitAwareness([
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [],
      [{ key: 'API_TOKEN', storedValue: 'encrypted-token', valueIv: 'iv', isSecret: true }],
      [{ path: '.env.local', storedContent: 'FOO=bar', contentIv: null, isSecret: false }],
    ]);

    const assets = await getWorkspaceRuntimeAssets(db as never, { workspaceId: 'ws-1' }, 'enc-key');

    expect(assets).toEqual({
      workspaceId: 'ws-1',
      envVars: [
        {
          key: 'API_TOKEN',
          value: '__SAM_SECRET_REQUIRES_EXEC_WITH_SECRETS__API_TOKEN__',
          isSecret: true,
        },
      ],
      files: [{ path: '.env.local', content: 'FOO=bar', isSecret: false }],
    });
    expect(mocks.decrypt).not.toHaveBeenCalled();
  });

  it('merges project, task profile, and skill runtime assets with skill precedence', async () => {
    const db = makeDbWithLimitAwareness([
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [{ profileId: 'profile-1', skillId: 'skill-1' }],
      [{ id: 'profile-1' }],
      [{ id: 'skill-1' }],
      [
        { key: 'SHARED_KEY', storedValue: 'project-value', valueIv: null, isSecret: false },
        { key: 'PROJECT_ONLY', storedValue: 'project-only', valueIv: null, isSecret: false },
        { key: 'SAM_CODEX_C2_CANDIDATE', storedValue: '1', valueIv: null, isSecret: false },
      ],
      [
        { path: 'shared.txt', storedContent: 'project-file', contentIv: null, isSecret: false },
        {
          path: 'project.txt',
          storedContent: 'project-only-file',
          contentIv: null,
          isSecret: false,
        },
      ],
      [
        { key: 'SHARED_KEY', storedValue: 'profile-value', valueIv: null, isSecret: false },
        { key: 'PROFILE_ONLY', storedValue: 'profile-only', valueIv: null, isSecret: false },
        { key: 'SAM_CODEX_C2_CANDIDATE', storedValue: '1', valueIv: null, isSecret: false },
      ],
      [
        { path: 'shared.txt', storedContent: 'profile-file', contentIv: null, isSecret: false },
        {
          path: 'profile.txt',
          storedContent: 'profile-only-file',
          contentIv: null,
          isSecret: false,
        },
      ],
      [
        { key: 'SHARED_KEY', storedValue: 'skill-value', valueIv: null, isSecret: false },
        { key: 'SKILL_ONLY', storedValue: 'skill-only', valueIv: null, isSecret: false },
      ],
      [
        { path: 'shared.txt', storedContent: 'skill-file', contentIv: null, isSecret: false },
        { path: 'skill.txt', storedContent: 'skill-only-file', contentIv: null, isSecret: false },
      ],
    ]);

    const assets = await getWorkspaceRuntimeAssets(db as never, { workspaceId: 'ws-1' }, 'enc-key');

    expect(assets.envVars).toEqual([
      { key: 'SHARED_KEY', value: 'skill-value', isSecret: false },
      { key: 'PROJECT_ONLY', value: 'project-only', isSecret: false },
      { key: 'PROFILE_ONLY', value: 'profile-only', isSecret: false },
      { key: 'SKILL_ONLY', value: 'skill-only', isSecret: false },
    ]);
    expect(assets.files).toEqual([
      { path: 'shared.txt', content: 'skill-file', isSecret: false },
      { path: 'project.txt', content: 'project-only-file', isSecret: false },
      { path: 'profile.txt', content: 'profile-only-file', isSecret: false },
      { path: 'skill.txt', content: 'skill-only-file', isSecret: false },
    ]);
  });

  it('uses taskless agent session runtime context when agentSessionId is supplied', async () => {
    const db = makeDbWithLimitAwareness([
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [
        {
          id: 'agent-session-1',
          workspaceId: 'ws-1',
          userId: 'user-1',
          profileId: 'profile-1',
          skillId: 'skill-1',
        },
      ],
      [{ id: 'profile-1' }],
      [{ id: 'skill-1' }],
      [],
      [],
      [{ key: 'PROFILE_ONLY', storedValue: 'profile-only', valueIv: null, isSecret: false }],
      [],
      [{ key: 'SKILL_ONLY', storedValue: 'skill-only', valueIv: null, isSecret: false }],
      [],
    ]);

    const assets = await getWorkspaceRuntimeAssets(
      db as never,
      { workspaceId: 'ws-1', agentSessionId: 'agent-session-1' },
      'enc-key'
    );

    expect(assets.envVars).toEqual([
      { key: 'PROFILE_ONLY', value: 'profile-only', isSecret: false },
      { key: 'SKILL_ONLY', value: 'skill-only', isSecret: false },
    ]);
  });

  it.each([true, false])(
    'requires explicit project consent even with an enabled profile (project %s)',
    async (granted) => {
      const workspace = {
        id: 'ws-1',
        userId: 'user-1',
        projectId: 'project-1',
        agentProfileHint: null,
      };
      const flag = { key: 'SAM_NETWORK_AUDIT', storedValue: '1', valueIv: null, isSecret: false };
      const db = makeDbWithLimitAwareness([
        [workspace],
        [workspace],
        [
          {
            id: 'session-1',
            workspaceId: 'ws-1',
            userId: 'user-1',
            profileId: 'profile-1',
            skillId: null,
          },
        ],
        [{ id: 'profile-1' }],
        granted ? [flag] : [],
        [],
        [flag],
        [],
      ]);
      const assets = await getWorkspaceRuntimeAssets(
        db as never,
        { workspaceId: 'ws-1', agentSessionId: 'session-1' },
        'enc-key'
      );
      expect(assets.envVars).toContainEqual({ key: flag.key, value: '1', isSecret: false });
      expect('networkAudit' in assets && assets.networkAudit === true).toBe(granted);
    }
  );

  it('takes the Codex candidate marker only from the validated session profile', async () => {
    const marker = 'SAM_CODEX_C2_CANDIDATE';
    const db = makeDbWithLimitAwareness([
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [
        {
          id: 'session-1',
          workspaceId: 'ws-1',
          userId: 'user-1',
          profileId: 'profile-1',
          skillId: 'skill-1',
        },
      ],
      [{ id: 'profile-1' }],
      [{ id: 'skill-1' }],
      [{ key: marker, storedValue: 'project-value', valueIv: null, isSecret: false }],
      [],
      [{ key: marker, storedValue: '1', valueIv: null, isSecret: false }],
      [],
      [{ key: marker, storedValue: 'skill-value', valueIv: null, isSecret: false }],
      [],
    ]);

    const assets = await getWorkspaceRuntimeAssets(
      db as never,
      { workspaceId: 'ws-1', agentSessionId: 'session-1' },
      'enc-key'
    );
    expect(assets.envVars.filter((item) => item.key === marker)).toEqual([
      { key: marker, value: '1', isSecret: false },
    ]);
  });

  it('cannot select the candidate from a project marker in another session', async () => {
    const marker = 'SAM_CODEX_C2_CANDIDATE';
    const db = makeDbWithLimitAwareness([
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [{ id: 'session-2', workspaceId: 'ws-1', userId: 'user-1', profileId: null, skillId: null }],
      [{ key: marker, storedValue: '1', valueIv: null, isSecret: false }],
      [],
    ]);

    const assets = await getWorkspaceRuntimeAssets(
      db as never,
      { workspaceId: 'ws-1', agentSessionId: 'session-2' },
      'enc-key'
    );
    expect(assets.envVars).toEqual([]);
  });

  it('fails closed when supplied agentSessionId belongs to another workspace', async () => {
    const db = makeDbWithLimitAwareness([
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [
        {
          id: 'agent-session-2',
          workspaceId: 'ws-2',
          userId: 'user-1',
          profileId: 'profile-1',
          skillId: null,
        },
      ],
    ]);

    await expect(
      getWorkspaceRuntimeAssets(
        db as never,
        { workspaceId: 'ws-1', agentSessionId: 'agent-session-2' },
        'enc-key'
      )
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('does not read runtime asset rows for a missing agent session', async () => {
    const db = makeDbWithLimitAwareness([
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [],
    ]);

    await expect(
      getWorkspaceRuntimeAssets(
        db as never,
        { workspaceId: 'ws-1', agentSessionId: 'rejected-session' },
        'enc-key'
      )
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(db.select).toHaveBeenCalledTimes(3);
  });

  it('fails closed when supplied agentSessionId references a profile outside the workspace project', async () => {
    const db = makeDbWithLimitAwareness([
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [{ id: 'ws-1', userId: 'user-1', projectId: 'project-1', agentProfileHint: null }],
      [
        {
          id: 'agent-session-1',
          workspaceId: 'ws-1',
          userId: 'user-1',
          profileId: 'profile-from-other-project',
          skillId: null,
        },
      ],
      [],
      [],
    ]);

    await expect(
      getWorkspaceRuntimeAssets(
        db as never,
        { workspaceId: 'ws-1', agentSessionId: 'agent-session-1' },
        'enc-key'
      )
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('selected secret resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.decrypt.mockResolvedValue('synthetic-selected');
  });
  const workspace = { id: 'ws', userId: 'user', projectId: 'project', agentProfileHint: null };
  const session = {
    id: 'session',
    workspaceId: 'ws',
    userId: 'user',
    profileId: 'profile',
    skillId: 'skill',
  };
  it('merges before decrypting and decrypts only the winning selected row', async () => {
    const db = makeDbWithLimitAwareness([
      [workspace],
      [session],
      [{ id: 'profile' }],
      [{ id: 'skill' }],
      [
        { key: 'SELECTED', storedValue: 'project-cipher', valueIv: 'iv', isSecret: true },
        { key: 'OTHER', storedValue: 'invalid', valueIv: null, isSecret: true },
      ],
      [{ key: 'SELECTED', storedValue: 'profile-cipher', valueIv: 'iv', isSecret: true }],
      [{ key: 'SELECTED', storedValue: 'skill-cipher', valueIv: 'iv', isSecret: true }],
    ]);
    const result = await getSecretExecutionEnv(
      db as never,
      { workspaceId: 'ws', agentSessionId: 'session' },
      'key',
      ['SELECTED']
    );
    expect(result.envVars).toEqual([
      { key: 'SELECTED', value: 'synthetic-selected', isSecret: true },
      { key: 'OTHER', value: '__SAM_SECRET_REQUIRES_EXEC_WITH_SECRETS__OTHER__', isSecret: true },
    ]);
    expect(mocks.decrypt).toHaveBeenCalledExactlyOnceWith('skill-cipher', 'iv', 'key');
  });
  it('rejects an unrecognized name without decrypting', async () => {
    const db = makeDbWithLimitAwareness([
      [workspace],
      [{ ...session, profileId: null, skillId: null }],
      [],
    ]);
    await expect(
      getSecretExecutionEnv(db as never, { workspaceId: 'ws', agentSessionId: 'session' }, 'key', [
        'MISSING',
      ])
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(mocks.decrypt).not.toHaveBeenCalled();
  });
  it('rejects a session from another workspace before reading secrets', async () => {
    const db = makeDbWithLimitAwareness([[workspace], [{ ...session, workspaceId: 'other' }]]);
    await expect(
      getSecretExecutionEnv(db as never, { workspaceId: 'ws', agentSessionId: 'session' }, 'key', [
        'SELECTED',
      ])
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(mocks.decrypt).not.toHaveBeenCalled();
  });
});
