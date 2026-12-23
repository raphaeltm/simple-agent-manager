import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { loadInstantRestoreWorkspace } from '../../../src/services/instant-restore-workspace';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';
let sqlite: Database.Database;
let env: Env;
const input = {
  workspaceId: 'workspace-1',
  userId: 'user-1',
  projectId: 'project-1',
  chatSessionId: 'chat-1',
};
beforeEach(() => {
  sqlite = new Database(':memory:');
  createSchemaTables(sqlite, [
    schema.users,
    schema.projects,
    schema.workspaces,
    schema.projectGitlabRepositories,
  ]);
  sqlite
    .prepare(
      "INSERT INTO users (id,name,email,github_id) VALUES ('user-1','Developer','developer@example.com',123)"
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO projects (id,user_id,name,normalized_name,installation_id,repository,default_branch,repo_provider) VALUES ('project-1','user-1','Project','project','installation-1','owner/repo','develop','github')"
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO workspaces (id,user_id,project_id,chat_session_id,name,repository,branch,vm_size,vm_location) VALUES ('workspace-1','user-1','project-1','chat-1','Task workspace','owner/repo','sam/task-change','small','auto')"
    )
    .run();
  env = { DATABASE: createSqliteD1(sqlite) } as Env;
});
afterEach(() => sqlite.close());
describe('canonical cold Instant workspace Git metadata', () => {
  it('uses project default branch independently of task checkout, with owned user Git identity', async () => {
    expect(await loadInstantRestoreWorkspace(env, input)).toEqual({
      workspaceId: 'workspace-1',
      repository: 'owner/repo',
      branch: 'sam/task-change',
      defaultBranch: 'develop',
      baseBranch: 'develop',
      repoProvider: 'github',
      cloneUrl: null,
      repositoryHost: null,
      repositoryPath: null,
      gitUserName: 'Developer',
      gitUserEmail: 'developer@example.com',
      githubId: '123',
    });
  });
  it('retains canonical GitLab repository source and project default branch', async () => {
    sqlite
      .prepare(
        "UPDATE projects SET repo_provider = 'gitlab', repository = 'group/repo' WHERE id = 'project-1'"
      )
      .run();
    sqlite
      .prepare("UPDATE workspaces SET repository = 'group/repo' WHERE id = 'workspace-1'")
      .run();
    sqlite
      .prepare(
        "INSERT INTO project_gitlab_repositories (id,project_id,user_id,host,gitlab_project_id,path_with_namespace,http_url_to_repo,default_branch) VALUES ('gitlab-meta','project-1','user-1','gitlab.example.test',123,'group/repo','https://gitlab.example.test/group/repo.git','stale-metadata-branch')"
      )
      .run();
    expect(await loadInstantRestoreWorkspace(env, input)).toMatchObject({
      repoProvider: 'gitlab',
      repository: 'group/repo',
      cloneUrl: 'https://gitlab.example.test/group/repo.git',
      repositoryHost: 'gitlab.example.test',
      repositoryPath: 'group/repo',
      defaultBranch: 'develop',
      baseBranch: 'develop',
      branch: 'sam/task-change',
    });
  });
  it('fails closed when a GitLab project lacks repository metadata', async () => {
    sqlite.prepare("UPDATE projects SET repo_provider = 'gitlab' WHERE id = 'project-1'").run();
    await expect(loadInstantRestoreWorkspace(env, input)).rejects.toThrow(
      'GitLab repository metadata is missing'
    );
  });
  it.each(['userId', 'projectId', 'chatSessionId', 'workspaceId'] as const)(
    'rejects conflicting %s ownership rather than hydrating another session',
    async (field) => {
      await expect(
        loadInstantRestoreWorkspace(env, { ...input, [field]: 'foreign-identity' })
      ).rejects.toThrow('Git identity unavailable or changed');
    }
  );
  it.each([
    ['missing canonical default', "UPDATE projects SET default_branch = ''"],
    ['missing task checkout', "UPDATE workspaces SET branch = ''"],
    ['changed project repository', "UPDATE projects SET repository = 'different/repo'"],
    ['missing project', 'DELETE FROM projects'],
    ['missing user', 'DELETE FROM users'],
  ])('fails closed for %s', async (_name, mutation) => {
    sqlite.exec(mutation);
    await expect(loadInstantRestoreWorkspace(env, input)).rejects.toThrow(
      'Git identity unavailable or changed'
    );
  });
  it('reserves one empty repo across concurrent starts, then reuses it on restore', async () => {
    const repos = new Set<string>();
    const create = vi.fn(async (name: string) => {
      if (repos.has(name)) throw new Error('conflict');
      repos.add(name);
      return { name, remote: 'https://git.example.test/git/' + name + '.git' };
    });
    const get = vi.fn(async (name: string) => ({
      name,
      remote: repos.has(name) ? 'https://git.example.test/git/' + name + '.git' : '',
    }));
    const enabled = {
      ...env,
      ARTIFACTS_ENABLED: 'true',
      ARTIFACTS: { create, get },
    } as unknown as Env;
    const [a, b] = await Promise.all([
      loadInstantRestoreWorkspace(enabled, input),
      loadInstantRestoreWorkspace(enabled, input),
    ]);
    expect(a.internalGitUrl).toMatch(/^https:\/\/git.example.test\/git\/sam-/);
    expect(b.internalGitUrl).toBe(a.internalGitUrl);
    expect(a.repository).toBe('owner/repo');
    expect(repos.size).toBe(1);
    create.mockClear();
    expect((await loadInstantRestoreWorkspace(enabled, input)).internalGitUrl).toBe(
      a.internalGitUrl
    );
    expect(create).not.toHaveBeenCalled();
    expect((await loadInstantRestoreWorkspace(env, input)).internalGitUrl).toBeUndefined();
  });

  it('preserves the shared repo if one chat disappears while another saves the URL', async () => {
    sqlite.exec(`INSERT INTO workspaces (id,user_id,project_id,chat_session_id,name,repository,branch,vm_size,vm_location)
      SELECT 'workspace-2',user_id,project_id,'chat-2','Other',repository,branch,vm_size,vm_location FROM workspaces`);
    const second = { ...input, workspaceId: 'workspace-2', chatSessionId: 'chat-2' };
    const started = Promise.withResolvers<string>();
    const resume = Promise.withResolvers<void>();
    const remove = vi.fn();
    const repo = (name: string) => ({
      name,
      remote: 'https://git.example.test/git/' + name + '.git',
    });
    const create = vi
      .fn()
      .mockImplementationOnce(async (name: string) => {
        started.resolve(name);
        await resume.promise;
        return repo(name);
      })
      .mockRejectedValue(new Error('conflict'));
    const enabled = {
      ...env,
      ARTIFACTS_ENABLED: 'true',
      ARTIFACTS: { create, get: repo, delete: remove },
    } as unknown as Env;
    const pending = loadInstantRestoreWorkspace(enabled, input);
    const name = await started.promise;
    const winner = await loadInstantRestoreWorkspace(enabled, second);
    expect(winner.internalGitUrl).toBe(repo(name).remote);
    sqlite.prepare('DELETE FROM workspaces WHERE id=?').run(input.workspaceId);
    resume.resolve();
    await pending;
    expect(remove).not.toHaveBeenCalled();
    expect((await loadInstantRestoreWorkspace(enabled, second)).internalGitUrl).toBe(
      winner.internalGitUrl
    );
  });

  it('removes a late creation when its owning project really was deleted', async () => {
    const remove = vi.fn().mockResolvedValue(true);
    const create = vi.fn(async (name: string) => {
      sqlite.prepare('DELETE FROM projects WHERE id=?').run(input.projectId);
      return { name, remote: 'https://git.example.test/git/' + name + '.git' };
    });
    const enabled = {
      ...env,
      ARTIFACTS_ENABLED: 'true',
      ARTIFACTS: { create, delete: remove },
    } as unknown as Env;
    expect((await loadInstantRestoreWorkspace(enabled, input)).internalGitUrl).toBeUndefined();
    expect(remove).toHaveBeenCalledWith(create.mock.calls[0]![0]);
  });

  it('recovers a lost creation response when get omits the remote', async () => {
    const account = 'a'.repeat(32);
    const get = vi.fn(async (name: string) => ({ name, remote: '' }));
    const create = vi.fn().mockRejectedValue(new Error('response lost'));
    const enabled = {
      ...env,
      CF_ACCOUNT_ID: account,
      ARTIFACTS_ENABLED: 'true',
      ARTIFACTS: { create, get },
    } as unknown as Env;
    const restored = await loadInstantRestoreWorkspace(enabled, input);
    const name = create.mock.calls[0]![0];
    expect(get).toHaveBeenCalledWith(name);
    expect(restored.internalGitUrl).toBe(
      `https://${account}.artifacts.cloudflare.net/git/default/${name}.git`
    );
    expect((await loadInstantRestoreWorkspace(enabled, input)).internalGitUrl).toBe(
      restored.internalGitUrl
    );
    expect(create).toHaveBeenCalledOnce();
  });

  it('keeps the original source usable when storage is unavailable or at quota', async () => {
    const create = vi.fn().mockRejectedValue(new Error('unavailable'));
    const enabled = {
      ...env,
      ARTIFACTS_ENABLED: 'true',
      ARTIFACTS: { create },
      ARTIFACTS_MAX_REPOS_PER_USER: '1',
    } as unknown as Env;
    sqlite.exec(
      "INSERT INTO projects (id,user_id,name,normalized_name,installation_id,repository,repo_provider,artifacts_repo_id) VALUES ('owned','user-1','Other','other','installation-1','other','artifacts','other')"
    );
    expect((await loadInstantRestoreWorkspace(enabled, input)).internalGitUrl).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    sqlite.exec("DELETE FROM projects WHERE id='owned'");
    const result = await loadInstantRestoreWorkspace(enabled, input);
    expect(result.internalGitUrl).toBeUndefined();
    expect(result.repository).toBe('owner/repo');
    expect(create).toHaveBeenCalledOnce();
  });
});
