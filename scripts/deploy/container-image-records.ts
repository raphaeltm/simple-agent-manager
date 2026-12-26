/**
 * Which image digests this installation's own deploys pushed, and for which inputs.
 *
 * A registry tag is not proof of that: credentials for the account registry can push to any
 * repository in it, and workspaces receive some for their build cache. So `container-image-reuse.ts`
 * deploys, or appends to, only a digest that a deploy computed itself and recorded here. A record is
 * an object in the installation's Pulumi state bucket, which only deploys can write, carrying an
 * HMAC made from the private Pulumi passphrase (the scheme of installer-build-cache.mjs). Without
 * a valid record the image is built.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { jsonObject } from './container-image-fingerprints';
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
}): ImageRecords {
  const authKey = cacheAuthKey(input.passphrase, MAC_CONTEXT) as Buffer;
  const mac = (kind: 'location' | 'record', fields: string[]) =>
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
  return {
    read: (repository, name) =>
      scratch(async (file) => {
        if (!(await input.store.get(location(repository, name), file))) return null;
        if (statSync(file).size > MAX_RECORD_BYTES) return null;
        const record = jsonObject(readFileSync(file, 'utf8'), 'container image record');
        const { digest, mac: signature } = record;
        if (typeof digest !== 'string' || !DIGEST.test(digest)) return null;
        if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) return null;
        const expected = mac('record', [repository, name, digest]);
        return timingSafeEqual(Buffer.from(signature, 'hex'), expected) ? digest : null;
      }),
    write: (repository, name, digest) =>
      scratch(async (file) => {
        if (!DIGEST.test(digest)) throw new Error('Unexpected container image digest');
        const signature = mac('record', [repository, name, digest]).toString('hex');
        writeFileSync(file, JSON.stringify({ digest, mac: signature }), { mode: 0o600 });
        await input.store.put(location(repository, name), file);
      }),
  };
}

/** Records in the state bucket of the deploy environment. Throws when it cannot be used. */
export function imageRecordsFromEnv(env: NodeJS.ProcessEnv, work: string): ImageRecords {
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
