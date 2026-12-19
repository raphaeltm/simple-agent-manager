import type {
  RepoBranchesResponse,
  RepoCompareFile,
  RepoCompareResponse,
  RepoFileContent,
  RepoTreeEntry,
  RepoTreeResponse,
} from '@simple-agent-manager/shared';
import { errors } from '@simple-agent-manager/worker-core';
import { createPatch } from 'diff';
import git from 'isomorphic-git';
import webHttp from 'isomorphic-git/http/web';

import type { Env } from '../env';
import { repoHostingPorts } from '../ports';
import { type ArtifactsBudget, withArtifactsBudget } from './artifacts-budget';
import { createFetchHttpClient } from './fetch-http-client';
import { MemoryFS } from './memory-fs';
import type { RepoBrowser } from './types';
import { basename, guessContentType, isBinaryBytes, maxCompareFiles, maxInlineBytes } from './util';

const DEFAULT_ARTIFACTS_TOKEN_TTL = 3600;
const DIR = '/repo';

/** isomorphic-git's fs param type (our MemoryFS satisfies the promises shape). */
type IsoFs = Parameters<typeof git.clone>[0]['fs'];
type OnAuth = Parameters<typeof git.clone>[0]['onAuth'];

interface ArtifactsRepoInfo {
  remote: string;
  onAuth: OnAuth;
  http: Parameters<typeof git.clone>[0]['http'];
}

function countPatchLines(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions++;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
  }
  return { additions, deletions };
}

/**
 * Recursively collect blob/tree entries at `ref` using isomorphic-git's `walk`.
 *
 * CRITICAL: isomorphic-git's walk PRUNES recursion into a node's children when
 * `map` returns `null` (`_walk`: `if (parent !== null) { iterate(children) }`).
 * Every node we want to descend past — the root and any tree — MUST return a
 * non-null value (`undefined`), or the walk stops there. Returning `null` from
 * the root yields a completely empty tree. Exported so a real-git regression
 * test can exercise the recursion (the class-level tests mock `git.walk`).
 */
export async function collectTreeEntries(
  fs: IsoFs,
  dir: string,
  ref: string,
  budget?: ArtifactsBudget
): Promise<RepoTreeEntry[]> {
  const entries: RepoTreeEntry[] = [];
  await git.walk({
    fs,
    dir,
    trees: [git.TREE({ ref })],
    iterate: async (walk, children) => {
      const results = [];
      for (const child of children) results.push(await walk(child));
      return results;
    },
    map: async (filepath, [entry]) => {
      budget?.visit(filepath);
      if (filepath === '.' || !entry) return undefined; // recurse into children
      const type = await entry.type();
      if (type !== 'blob' && type !== 'tree') return null; // prune gitlinks/commits
      entries.push({ path: filepath, name: basename(filepath), type, size: null });
      return undefined; // record this node, but keep descending into subtrees
    },
  });
  return entries;
}

/**
 * Two-tree diff walk between `baseOid` and `headOid`. Same recursion rule as
 * {@link collectTreeEntries}: trees must return `undefined` so nested changed
 * files are reached. Bounded by `fileCap` to protect Worker CPU/memory.
 */
export async function collectCompareFiles(
  fs: IsoFs,
  dir: string,
  baseOid: string,
  headOid: string,
  fileCap: number,
  budget?: ArtifactsBudget
): Promise<{ files: RepoCompareFile[]; truncated: boolean }> {
  let truncated = false;
  const files: RepoCompareFile[] = [];
  await git.walk({
    fs,
    dir,
    trees: [git.TREE({ ref: baseOid }), git.TREE({ ref: headOid })],
    iterate: async (walk, children) => {
      const results = [];
      for (const child of children) results.push(await walk(child));
      return results;
    },
    map: async (filepath, [a, b]) => {
      budget?.visit(filepath);
      if (filepath === '.') return undefined; // recurse into root children
      const aType = a ? await a.type() : null;
      const bType = b ? await b.type() : null;
      if (aType === 'tree' || bType === 'tree') return undefined; // descend into subtree
      const aOid = a ? await a.oid() : null;
      const bOid = b ? await b.oid() : null;
      if (aOid === bOid) return undefined;
      if (files.length >= fileCap) {
        truncated = true;
        return undefined;
      }

      files.push(await compareFile(fs, dir, filepath, aOid, bOid, budget));
      return undefined;
    },
  });
  files.sort((x, y) => x.path.localeCompare(y.path));
  return { files, truncated };
}

async function compareFile(
  fs: IsoFs,
  dir: string,
  filepath: string,
  aOid: string | null,
  bOid: string | null,
  budget?: ArtifactsBudget
): Promise<RepoCompareFile> {
  const aBytes = aOid ? (await git.readBlob({ fs, dir, oid: aOid })).blob : new Uint8Array();
  const bBytes = bOid ? (await git.readBlob({ fs, dir, oid: bOid })).blob : new Uint8Array();
  const status = !aOid ? 'added' : !bOid ? 'removed' : 'modified';

  if (isBinaryBytes(aBytes) || isBinaryBytes(bBytes)) {
    return {
      path: filepath,
      status,
      additions: 0,
      deletions: 0,
      patch: null,
      patchTruncated: false,
      isBinary: true,
    };
  }
  budget?.chargeDiff(aBytes.byteLength + bBytes.byteLength);
  const aText = new TextDecoder().decode(aBytes);
  const bText = new TextDecoder().decode(bBytes);
  const patch = budget
    ? createPatch(filepath, aText, bText, undefined, undefined, {
        timeout: budget.remainingMs(),
        maxEditLength: budget.limit('ARTIFACTS_BROWSE_MAX_DIFF_EDITS'),
      })
    : createPatch(filepath, aText, bText);
  if (patch === undefined) {
    if (budget) budget.refuse();
    throw errors.badRequest('Unable to generate repository comparison');
  }
  const { additions, deletions } = countPatchLines(patch);
  return {
    path: filepath,
    status,
    additions,
    deletions,
    patch,
    patchTruncated: false,
    isBinary: false,
  };
}

/**
 * Cloudflare Artifacts implementation of {@link RepoBrowser} using isomorphic-git
 * in the Worker runtime. Artifacts does NOT support partial-clone `filter`, so we
 * use shallow (`depth: 1`) single-branch clone/fetch into an in-memory fs and read
 * trees/blobs locally. Proven against real workerd (idea §10). Access is governed
 * by project membership (no GitHub user∩app gate applies).
 */
export class ArtifactsRepoBrowser implements RepoBrowser {
  private infoPromise: Promise<ArtifactsRepoInfo> | null = null;

  constructor(
    private readonly repoId: string,
    private readonly defaultBranch: string,
    private readonly env: Env,
    /**
     * Stored clone URL (`project.repository`, captured from `create().remote` at
     * project creation). Preferred over the Artifacts binding's `get().remote`,
     * which has been observed to come back empty/undefined on staging — an empty
     * URL makes isomorphic-git throw `TypeError: reading 'split'` in
     * `extractAuthFromUrl`. Mirrors the fallback in `routes/workspaces/runtime.ts`.
     */
    private readonly storedRemoteUrl?: string | null
  ) {}

  private async info(budget?: ArtifactsBudget): Promise<ArtifactsRepoInfo> {
    if (!this.infoPromise) {
      this.infoPromise = (async () => {
        // The binding as before; otherwise the backend a self-host build registered.
        const binding = this.env.ARTIFACTS ?? repoHostingPorts().artifacts.resolve(this.env);
        if (!binding) throw errors.badRequest('Artifacts is not enabled on this deployment');
        const repo = await (budget
          ? budget.metadata(binding.get(this.repoId))
          : binding.get(this.repoId));
        budget?.check();
        const ttl =
          parseInt(this.env.ARTIFACTS_TOKEN_TTL_SECONDS || '', 10) || DEFAULT_ARTIFACTS_TOKEN_TTL;
        const pendingToken = repo.createToken('read', ttl);
        const token = await (budget ? budget.metadata(pendingToken) : pendingToken);
        budget?.check();
        const onAuth: OnAuth = () => ({ username: 'x', password: token.plaintext });
        // Prefer the stored clone URL; `get().remote` is empty on staging.
        const remote = this.storedRemoteUrl || repo.remote;
        if (!remote) {
          throw errors.badRequest('Artifacts repository has no resolvable clone URL');
        }
        return {
          remote,
          onAuth,
          // Native RPC bindings fabricate unknown methods; extensions belong to the fallback.
          http:
            !this.env.ARTIFACTS && binding.remoteFetch
              ? createFetchHttpClient(binding.remoteFetch)
              : webHttp,
        };
      })();
    }
    return this.infoPromise;
  }

  /** Shallow single-branch clone of `ref` into a fresh in-memory fs. */
  private async cloneRef(ref: string, budget: ArtifactsBudget): Promise<IsoFs> {
    const { remote, onAuth, http } = await this.info(budget);
    budget.check();
    const fs = new MemoryFS(budget.limit('ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES') * 2, () =>
      budget.refuse()
    ) as unknown as IsoFs;
    // noCheckout: we read objects via walk/readBlob, never the working tree — this
    // avoids writing a second copy of every blob into the in-memory fs.
    await git.clone({
      fs,
      http: budget.http(http),
      dir: DIR,
      url: remote,
      ref,
      singleBranch: true,
      depth: 1,
      noCheckout: true,
      onAuth,
    });
    return fs;
  }

  async listBranches(): Promise<RepoBranchesResponse> {
    const { remote, onAuth, http } = await this.info();
    const refs = await git.listServerRefs({
      http,
      url: remote,
      prefix: 'refs/heads/',
      onAuth,
    });
    const names = refs.map((r) => r.ref.replace(/^refs\/heads\//, '')).filter((n) => n.length > 0);
    // Default branch first, then the rest alphabetically.
    const rest = names.filter((n) => n !== this.defaultBranch).sort((a, b) => a.localeCompare(b));
    const ordered = names.includes(this.defaultBranch) ? [this.defaultBranch, ...rest] : rest;
    return {
      branches: ordered.map((name) => ({ name, isDefault: name === this.defaultBranch })),
      truncated: false,
    };
  }

  async listTree(ref: string): Promise<RepoTreeResponse> {
    return withArtifactsBudget(this.env, (budget) => this.listTreeBounded(ref, budget));
  }

  private async listTreeBounded(ref: string, budget: ArtifactsBudget): Promise<RepoTreeResponse> {
    const fs = await this.cloneRef(ref, budget);
    const entries = await collectTreeEntries(fs, DIR, ref, budget);
    return { ref, path: '', entries, truncated: false };
  }

  private async readFileBytes(fs: IsoFs, ref: string, path: string): Promise<Uint8Array> {
    const oid = await git.resolveRef({ fs, dir: DIR, ref });
    try {
      const { blob } = await git.readBlob({ fs, dir: DIR, oid, filepath: path });
      return blob;
    } catch {
      throw errors.notFound('File');
    }
  }

  async getFile(ref: string, path: string): Promise<RepoFileContent> {
    return withArtifactsBudget(this.env, (budget) => this.getFileBounded(ref, path, budget));
  }

  private async getFileBounded(
    ref: string,
    path: string,
    budget: ArtifactsBudget
  ): Promise<RepoFileContent> {
    const fs = await this.cloneRef(ref, budget);
    const bytes = await this.readFileBytes(fs, ref, path);
    const size = bytes.length;
    const base: RepoFileContent = {
      ref,
      path,
      size,
      isBinary: false,
      tooLarge: false,
      content: null,
      rawUrl: null,
    };
    if (size > maxInlineBytes(this.env)) return { ...base, tooLarge: true };
    if (isBinaryBytes(bytes)) return { ...base, isBinary: true };
    return { ...base, content: new TextDecoder().decode(bytes) };
  }

  async getRawFile(ref: string, path: string): Promise<{ bytes: Uint8Array; contentType: string }> {
    return withArtifactsBudget(this.env, (budget) => this.getRawFileBounded(ref, path, budget));
  }

  private async getRawFileBounded(
    ref: string,
    path: string,
    budget: ArtifactsBudget
  ): Promise<{ bytes: Uint8Array; contentType: string }> {
    const fs = await this.cloneRef(ref, budget);
    const bytes = await this.readFileBytes(fs, ref, path);
    return { bytes, contentType: guessContentType(path) };
  }

  async compare(base: string, head: string): Promise<RepoCompareResponse> {
    return withArtifactsBudget(this.env, (budget) => this.compareBounded(base, head, budget));
  }

  private async compareBounded(
    base: string,
    head: string,
    budget: ArtifactsBudget
  ): Promise<RepoCompareResponse> {
    const { remote, onAuth, http } = await this.info(budget);
    budget.check();
    const fs = new MemoryFS(budget.limit('ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES') * 2, () =>
      budget.refuse()
    ) as unknown as IsoFs;
    await git.clone({
      fs,
      http: budget.http(http),
      dir: DIR,
      url: remote,
      ref: base,
      singleBranch: true,
      depth: 1,
      noCheckout: true,
      onAuth,
    });
    await git.fetch({
      fs,
      http: budget.http(http),
      dir: DIR,
      url: remote,
      ref: head,
      singleBranch: true,
      depth: 1,
      onAuth,
    });

    const baseOid = await git.resolveRef({ fs, dir: DIR, ref: base });
    const headOid = await git
      .resolveRef({ fs, dir: DIR, ref: `refs/remotes/origin/${head}` })
      .catch(() => git.resolveRef({ fs, dir: DIR, ref: head }));

    const fileCap = maxCompareFiles(this.env);
    const { files, truncated } = await collectCompareFiles(
      fs,
      DIR,
      baseOid,
      headOid,
      fileCap,
      budget
    );
    return {
      base,
      head,
      files,
      totalAdditions: files.reduce((n, f) => n + f.additions, 0),
      totalDeletions: files.reduce((n, f) => n + f.deletions, 0),
      filesChanged: files.length,
      truncated,
    };
  }
}

export function createArtifactsRepoBrowser(opts: {
  repoId: string;
  defaultBranch: string;
  env: Env;
  /** Stored clone URL (`project.repository`); preferred over `get().remote`. */
  storedRemoteUrl?: string | null;
}): ArtifactsRepoBrowser {
  return new ArtifactsRepoBrowser(opts.repoId, opts.defaultBranch, opts.env, opts.storedRemoteUrl);
}
