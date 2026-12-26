import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { imageRecordsFromEnv, signedImageRecords } from './container-image-records';

const REPOSITORY = `registry.cloudflare.com/${'a'.repeat(32)}/sam-api-staging-vmagentcontainer-staging`;
const NAME = `inputs-${'1'.repeat(64)}`;
const DIGEST = `sha256:${'d'.repeat(64)}`;
const OTHER = `sha256:${'e'.repeat(64)}`;
const PASSPHRASE = 'this-installation-passphrase';

describe('signedImageRecords', () => {
  let work: string;
  let objects: Map<string, string>;
  const records = (passphrase = PASSPHRASE) =>
    signedImageRecords({
      passphrase,
      work,
      store: {
        get: async (key, file) => {
          const body = objects.get(key);
          if (body === undefined) return false;
          writeFileSync(file, body);
          return true;
        },
        put: async (key, file) => {
          objects.set(key, readFileSync(file, 'utf8'));
        },
      },
    });
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'sam-records-'));
    objects = new Map();
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const only = () => {
    const [entry] = objects;
    return { key: entry[0], record: JSON.parse(entry[1]) as Record<string, string> };
  };

  it('returns what a deploy recorded, for that repository and name only', async () => {
    expect(await records().read(REPOSITORY, NAME)).toBeNull();
    await records().write(REPOSITORY, NAME, DIGEST);
    expect(await records().read(REPOSITORY, NAME)).toBe(DIGEST);
    expect(await records().read(`${REPOSITORY}x`, NAME)).toBeNull();
    expect(await records().read(REPOSITORY, `${NAME}x`)).toBeNull();
    expect(only().key).toMatch(/^images\/[a-f0-9]{64}\.json$/);
  });

  it.each([
    ['names another digest', (r: Record<string, string>) => ({ ...r, digest: OTHER })],
    ['is unsigned', ({ digest }: Record<string, string>) => ({ digest })],
    ['has a malformed signature', (r: Record<string, string>) => ({ ...r, mac: 'zz' })],
    ['names no digest', ({ mac }: Record<string, string>) => ({ mac })],
  ])('refuses a record that %s', async (_name, change) => {
    await records().write(REPOSITORY, NAME, DIGEST);
    const { key, record } = only();
    objects.set(key, JSON.stringify(change(record)));
    expect(await records().read(REPOSITORY, NAME)).toBeNull();
  });

  it('refuses a genuine record moved to another name', async () => {
    await records().write(REPOSITORY, 'inputs-old', OTHER);
    const moved = [...objects.values()][0];
    objects.clear();
    await records().write(REPOSITORY, NAME, DIGEST);
    objects.set(only().key, moved);
    expect(await records().read(REPOSITORY, NAME)).toBeNull();
  });

  it('refuses a record signed with another passphrase', async () => {
    await records('another-installation-passphrase').write(REPOSITORY, NAME, OTHER);
    const foreign = [...objects.values()][0];
    objects.clear();
    await records().write(REPOSITORY, NAME, DIGEST);
    objects.set(only().key, foreign);
    expect(await records().read(REPOSITORY, NAME)).toBeNull();
  });

  it('never writes something that is not a digest', async () => {
    await expect(records().write(REPOSITORY, NAME, 'latest')).rejects.toThrow();
    expect(objects.size).toBe(0);
  });

  it('throws on an unreadable record, and without a usable passphrase or bucket', async () => {
    await records().write(REPOSITORY, NAME, DIGEST);
    objects.set(only().key, 'not json');
    await expect(records().read(REPOSITORY, NAME)).rejects.toThrow('Unreadable');
    expect(() => records('short')).toThrow();
    const env = {
      CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
      PULUMI_STATE_BUCKET: 'sam-pulumi-state-staging',
      R2_ACCESS_KEY_ID: 'b'.repeat(32),
      R2_SECRET_ACCESS_KEY: 'c'.repeat(64),
      PULUMI_CONFIG_PASSPHRASE: PASSPHRASE,
    };
    expect(() => imageRecordsFromEnv(env, work)).not.toThrow();
    for (const name of Object.keys(env))
      expect(() => imageRecordsFromEnv({ ...env, [name]: undefined }, work)).toThrow();
  });
});
