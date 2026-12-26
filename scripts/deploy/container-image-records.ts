/**
 * Which image digests this installation's own deploys pushed, and for which inputs.
 *
 * A registry tag is not proof of that: it names whatever was pushed last. So
 * `container-image-reuse.ts` deploys, or appends to, only a digest that a deploy computed itself and
 * recorded here. A record is an object in the installation's Pulumi state bucket, which only deploys
 * can write, carrying an HMAC made from the private Pulumi passphrase (the scheme of
 * installer-build-cache.mjs). Without a valid record the image is built.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { jsonObject } from './container-image-fingerprints';
import type { BuildRecords } from './container-image-staging';
// @ts-expect-error Shared JavaScript cache helpers have no declaration file.
import { cacheAuthKey, r2CacheStore } from './installer-build-cache.mjs';
import type { BuildCacheStore } from './installer-engine-contract';

export interface ImageRecords {
  /** The digest recorded for `name` in `repository`, null without a valid record. Throws on doubt. */
  read(repository: string, name: string): Promise<string | null>;
  write(repository: string, name: string, digest: string): Promise<void>;
}

const MAC_CONTEXT = 'sam-container-image-records-v1';
const MAX_RECORD_BYTES = 4096;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

export function signedImageRecords(input: {
  store: BuildCacheStore;
  passphrase: string | undefined;
  work: string;
}): ImageRecords & BuildRecords {
  const authKey = cacheAuthKey(input.passphrase, MAC_CONTEXT) as Buffer;
  const mac = (kind: 'location' | 'record' | 'build', fields: string[]) =>
    createHmac('sha256', authKey)
      .update(JSON.stringify([kind, ...fields]))
      .digest();
  const location = (repository: string, name: string) =>
    `images/${mac('location', [repository, name]).toString('hex')}.json`;
  const scratch = async <T>(use: (file: string) => Promise<T>): Promise<T> => {
    mkdirSync(input.work, { recursive: true, mode: 0o700 });
    const directory = mkdtempSync(join(input.work, 'record-'));
    try {
      return await use(join(directory, 'record.json'));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  const signature = (repository: string, name: string, digest: string, builtAt?: unknown) =>
    builtAt === undefined
      ? mac('record', [repository, name, digest])
      : mac('build', [repository, name, digest, String(builtAt)]);
  const load = (repository: string, name: string, dated: boolean) =>
    scratch(async (file) => {
      if (!(await input.store.get(location(repository, name), file))) return null;
      if (statSync(file).size > MAX_RECORD_BYTES) return null;
      const record = jsonObject(readFileSync(file, 'utf8'), 'container image record');
      const { digest, builtAt, mac: signed } = record;
      if (typeof digest !== 'string' || !DIGEST.test(digest)) return null;
      if (typeof signed !== 'string' || !/^[a-f0-9]{64}$/.test(signed)) return null;
      const expected = signature(repository, name, digest, dated ? builtAt : undefined);
      return timingSafeEqual(Buffer.from(signed, 'hex'), expected) ? { digest, builtAt } : null;
    });
  const save = (repository: string, name: string, digest: string, builtAt?: number) =>
    scratch(async (file) => {
      if (!DIGEST.test(digest)) throw new Error('Unexpected container image digest');
      const signed = signature(repository, name, digest, builtAt).toString('hex');
      // JSON leaves out an undefined time.
      writeFileSync(file, JSON.stringify({ digest, builtAt, mac: signed }), { mode: 0o600 });
      await input.store.put(location(repository, name), file);
    });
  return {
    read: async (repository, name) => (await load(repository, name, false))?.digest ?? null,
    write: (repository, name, digest) => save(repository, name, digest),
    async readBuild(repository, name) {
      const record = await load(repository, name, true);
      return record && typeof record.builtAt === 'number' && Number.isSafeInteger(record.builtAt)
        ? { digest: record.digest, builtAt: record.builtAt }
        : null;
    },
    writeBuild: (repository, name, { digest, builtAt }) => save(repository, name, digest, builtAt),
  };
}

/** Records in the state bucket of the deploy environment. Throws when it cannot be used. */
export function imageRecordsFromEnv(
  env: NodeJS.ProcessEnv,
  work: string
): ImageRecords & BuildRecords {
  return signedImageRecords({
    store: r2CacheStore({
      accountId: env.CLOUDFLARE_ACCOUNT_ID ?? '',
      bucket: env.PULUMI_STATE_BUCKET ?? '',
      accessKeyId: env.R2_ACCESS_KEY_ID ?? '',
      secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? '',
      work,
    }) as BuildCacheStore,
    passphrase: env.PULUMI_CONFIG_PASSPHRASE,
    work,
  });
}
