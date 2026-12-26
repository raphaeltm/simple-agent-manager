import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { jsonObject } from './container-image-fingerprints.js';
import type { RecentBuild } from './container-image-reuse.js';
// @ts-expect-error Shared JavaScript cache helpers have no declaration file.
import * as buildCache from './installer-build-cache.mjs';
import type { BuildCacheStore, EngineOptions } from './installer-engine-contract.js';

export const VM_AGENT_OUTPUTS = buildCache.VM_AGENT_OUTPUTS as string[];
export const CLI_OUTPUTS = buildCache.CLI_OUTPUTS as string[];
export type CachedBuild = (
  kind: string,
  inputs: Record<string, string>,
  files: string[],
  sourcePath: string,
  build: () => Promise<unknown>
) => Promise<void>;

/** Which container image digest this installation itself pushed for a registry tag. */
export interface ImageReceipts {
  /** The authenticated digest, or null. Throws when the store cannot be read. */
  read(repository: string, tag: string): Promise<string | null>;
  write(repository: string, tag: string, digest: string): Promise<void>;
  /**
   * The image last built from these own inputs, with its build time (RecentBuilds in
   * container-image-reuse.ts). Null when a field is malformed; throws when it is unreadable.
   */
  readBuild(repository: string, ownKey: string): Promise<RecentBuild | null>;
  /** Null clears it. */
  writeBuild(repository: string, ownKey: string, build: RecentBuild | null): Promise<void>;
}

const RECEIPT = '.wrangler/installer-engine/container-image-receipt';
const DIGEST = /^sha256:[a-f0-9]{64}$/;

/**
 * Receipts are build-cache entries, so they carry the same HMAC as the cached binaries. A
 * registry tag alone proves nothing here: SAM's own runtime token can write the account's
 * container registry (RUNTIME_ACCOUNT, apps/installer/src/credentials.ts), and so can every
 * other holder of that permission. None of them holds the passphrase the HMAC derives from.
 */
function imageReceipts(
  store: BuildCacheStore,
  authKey: Buffer,
  root: string,
  work: string
): ImageReceipts {
  const file = join(root, RECEIPT);
  const prepare = () => {
    mkdirSync(work, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  };
  const load = async (key: string): Promise<string | null> => {
    prepare();
    if (!(await buildCache.restore(store, authKey, key, root, [RECEIPT], work))) return null;
    return readFileSync(file, 'utf8');
  };
  const save = async (key: string, content: string) => {
    prepare();
    writeFileSync(file, content);
    await buildCache.save(store, authKey, key, root, [RECEIPT], work);
  };
  const tagKey = (repository: string, tag: string) =>
    buildCache.cacheKey('container-image', { repository, tag }) as string;
  const buildKey = (repository: string, ownKey: string) =>
    buildCache.cacheKey('container-image-build', { repository, ownKey }) as string;
  return {
    async read(repository, tag) {
      const digest = await load(tagKey(repository, tag));
      return digest !== null && DIGEST.test(digest) ? digest : null;
    },
    write: (repository, tag, digest) => save(tagKey(repository, tag), digest),
    async readBuild(repository, ownKey) {
      const text = await load(buildKey(repository, ownKey));
      if (text === null) return null;
      const { tag, digest, builtAt } = jsonObject(text, 'image build receipt');
      if (typeof tag !== 'string' || !/^inputs-[a-f0-9]{64}$/.test(tag)) return null;
      if (typeof digest !== 'string' || !DIGEST.test(digest)) return null;
      if (typeof builtAt !== 'number' || !Number.isSafeInteger(builtAt)) return null;
      return { tag, digest, builtAt };
    },
    writeBuild: (repository, ownKey, build) =>
      save(buildKey(repository, ownKey), JSON.stringify(build)),
  };
}

/** Open the installation build cache in the state bucket, offer the restored source
 * bundle to later installations, and return the cache-or-build step. Without a
 * store (legacy CI, or a cache that cannot open) every step simply builds, and there
 * are no image receipts. */
export async function openEngineBuildCache(input: {
  options: EngineOptions;
  enabled: boolean;
  accountId: string;
  bucket: string;
  root: string;
  sourceCommit: string;
  /** This installation's private Pulumi passphrase; only an HMAC key derives from it. */
  passphrase: string | undefined;
  git(args: string[]): Promise<string>;
}): Promise<{ cached: CachedBuild; receipts?: ImageReceipts }> {
  const work = join(input.root, '.wrangler', 'installer-engine', 'cache');
  let store: BuildCacheStore | undefined;
  let authKey: Buffer | undefined;
  try {
    // Binary outputs are authenticated with this installation's own secret, so
    // another installation's (or a leaked old credential's) entries are a miss.
    if (input.enabled) authKey = buildCache.cacheAuthKey(input.passphrase) as Buffer;
    if (authKey)
      store = input.options.buildCache?.({
        accountId: input.accountId,
        bucket: input.bucket,
        work,
      });
  } catch {
    store = undefined;
  }
  // The source bundle needs no MAC: the restore re-verifies the approved commit itself.
  await buildCache.publishSourceBundle({
    store,
    root: input.root,
    commit: input.sourceCommit,
  });
  const cached: CachedBuild = async (kind, inputs, files, sourcePath, build) => {
    // A dirty input tree is never cached: the key would not describe what was built.
    const clean =
      store !== undefined &&
      (await input.git(['status', '--porcelain', '--', sourcePath])).trim() === '';
    await buildCache.cachedOutputs({
      store: clean ? store : undefined,
      authKey,
      key: buildCache.cacheKey(kind, inputs),
      root: input.root,
      files,
      work,
      build,
    });
  };
  return {
    cached,
    ...(store && authKey ? { receipts: imageReceipts(store, authKey, input.root, work) } : {}),
  };
}
