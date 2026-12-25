import { ARTIFACTS_DEFAULTS } from '@simple-agent-manager/shared';

import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { type ArtifactsBackend, resolveArtifactsBackend } from './backend';

export function maxInternalRepos(env: Env): number {
  return (
    Number.parseInt(env.ARTIFACTS_MAX_REPOS_PER_USER || '', 10) ||
    ARTIFACTS_DEFAULTS.MAX_REPOS_PER_USER
  );
}

export function validInternalRemote(remote: string, name: string): boolean {
  if (!URL.canParse(remote)) return false;
  const url = new URL(remote);
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.href === remote &&
    url.pathname
      .split('/')
      .pop()
      ?.replace(/\.git$/, '') === name
  );
}

type Reservation = { id: string; name: string | null; remote: string | null };

async function createOrRecover(
  env: Env,
  backend: ArtifactsBackend,
  name: string,
  read: () => Promise<Reservation | null>
) {
  try {
    return await backend.create(name);
  } catch (error) {
    // Another chat may already have saved the URL, even if get omits it.
    const winner = await read();
    if (winner?.name !== name) throw error;
    if (winner.remote) return { name, remote: winner.remote };
    if (!env.ARTIFACTS) throw error;
    const existing = await backend.get(name);
    if (existing.name !== name) throw error;
    if (existing.remote) return existing;

    // Reconstruct only a confirmed Cloudflare reservation in the default namespace.
    if (!/^[a-f0-9]{32}$/.test(env.CF_ACCOUNT_ID)) throw error;
    return {
      name,
      remote: `https://${env.CF_ACCOUNT_ID}.artifacts.cloudflare.net/git/default/${name}.git`,
    };
  }
}

// A workspace may race project creation or another chat. Reserve the name and
// quota together. A lost provider response leaves the same unguessable name
// for the next attempt, never a second repo or an import from the primary.
export async function ensureInternalRemote(
  env: Env,
  binding: { projectId: string } | { workspaceId: string }
): Promise<string | undefined> {
  const backend = resolveArtifactsBackend(env);
  if (!backend) return;
  const db = env.DATABASE;
  try {
    const read = () =>
      db
        .prepare(
          `SELECT id, artifacts_repo_id AS name, internal_git_url AS remote FROM projects
        WHERE id = ${'projectId' in binding ? '?' : '(SELECT project_id FROM workspaces WHERE id = ?)'}
        AND repo_provider IN ('github','gitlab')`
        )
        .bind('projectId' in binding ? binding.projectId : binding.workspaceId)
        .first<Reservation>();
    let row = await read();
    if (!row) return;
    if (!row.name) {
      const reserved = await db
        .prepare(
          `UPDATE projects SET artifacts_repo_id = ?
          WHERE id = ? AND artifacts_repo_id IS NULL
            AND repo_provider IN ('github','gitlab')
            AND (SELECT COUNT(*) FROM projects owned WHERE owned.user_id = projects.user_id
                 AND owned.artifacts_repo_id IS NOT NULL) < ?
          RETURNING id, artifacts_repo_id AS name, internal_git_url AS remote`
        )
        .bind('sam-' + crypto.randomUUID(), row.id, maxInternalRepos(env))
        .first<typeof row>();
      row = reserved ?? (await read());
    }
    if (!row?.name) {
      log.warn('internal_git.quota_unavailable', binding);
      return;
    }
    const { id, name } = row;
    if (row.remote) return validInternalRemote(row.remote, name) ? row.remote : undefined;
    const repo = await createOrRecover(env, backend, name, read);
    if (repo.name !== name || !validInternalRemote(repo.remote, name))
      throw new Error('Invalid internal Git binding');
    const saved = await db
      .prepare(
        'UPDATE projects SET internal_git_url = ? WHERE id = ? AND artifacts_repo_id = ? AND internal_git_url IS NULL'
      )
      .bind(repo.remote, id, name)
      .run();
    if (saved.meta.changes === 1) return repo.remote;
    // A chat can disappear while a sibling finishes provisioning. Only
    // deletion of the owning project justifies removing the shared repo.
    const owner = await db
      .prepare(
        'SELECT artifacts_repo_id AS name, internal_git_url AS remote FROM projects WHERE id = ?'
      )
      .bind(id)
      .first<Pick<Reservation, 'name' | 'remote'>>();
    if (owner?.name === name && owner.remote === repo.remote) return repo.remote;
    if (!owner) await backend.delete(name);
    log.warn('internal_git.reservation_lost', { projectId: id, name });
  } catch {
    // Primary work remains available. Do not log provider errors containing tokens.
    log.warn('internal_git.unavailable', binding);
  }
}
