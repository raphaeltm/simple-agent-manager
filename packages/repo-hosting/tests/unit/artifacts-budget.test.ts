import type { HttpClient } from 'isomorphic-git';
import { deflate } from 'pako';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import {
  type ArtifactsBrowseSettings,
  ArtifactsBudget,
  withArtifactsBudget,
} from '../../src/repo-browse/artifacts-budget';
import { MemoryFS } from '../../src/repo-browse/memory-fs';

function object(type: number, bytes: Uint8Array): Uint8Array {
  const header = [(type << 4) | (bytes.length & 15)];
  let length = Math.floor(bytes.length / 16);
  while (length) {
    header[header.length - 1] |= 128;
    header.push(length & 127);
    length = Math.floor(length / 128);
  }
  return Uint8Array.from([...header, ...(type === 7 ? new Uint8Array(20) : []), ...deflate(bytes)]);
}
function pack(...objects: Uint8Array[]): Uint8Array {
  return Uint8Array.from([
    80,
    65,
    67,
    75,
    0,
    0,
    0,
    2,
    0,
    0,
    0,
    objects.length,
    ...objects.flatMap((o) => [...o]),
    ...new Uint8Array(20),
  ]);
}
async function inspect(bytes: Uint8Array, env: ArtifactsBrowseSettings = {}) {
  const client: HttpClient = {
    request: async () => ({
      url: 'https://fixture.git',
      method: 'POST',
      statusCode: 200,
      statusMessage: 'OK',
      headers: {},
      body: (async function* () {
        yield bytes;
      })(),
    }),
  };
  const budget = new ArtifactsBudget(env);
  try {
    return await budget.http(client).request({ url: 'https://fixture.git', method: 'POST' });
  } finally {
    budget.close();
  }
}

afterEach(() => vi.useRealTimers());
describe('Artifacts pack admission', () => {
  it('accepts a valid bounded pack', async () => {
    await expect(inspect(pack(object(3, new Uint8Array(8))))).resolves.toMatchObject({
      statusCode: 200,
    });
  });
  it('refuses transfer before passing bytes to Git', async () => {
    await expect(
      inspect(new Uint8Array(100), { ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES: '99' })
    ).rejects.toMatchObject({ statusCode: 413 });
  });
  it('refuses a highly compressed oversized object before inflate', async () => {
    await expect(inspect(pack(object(3, new Uint8Array(1024 * 1024 + 1))))).rejects.toMatchObject({
      error: 'REPO_BROWSE_TOO_LARGE',
    });
  });
  it('refuses aggregate inflation across objects, independently of object count', async () => {
    await expect(
      inspect(pack(object(3, new Uint8Array(8)), object(3, new Uint8Array(8))), {
        ARTIFACTS_BROWSE_MAX_EXPANDED_BYTES: '15',
      })
    ).rejects.toMatchObject({ statusCode: 413 });
  });
  it('refuses too many objects even when their bytes fit', async () => {
    await expect(
      inspect(pack(object(3, new Uint8Array(1)), object(3, new Uint8Array(1))), {
        ARTIFACTS_BROWSE_MAX_OBJECTS: '1',
      })
    ).rejects.toMatchObject({ statusCode: 413 });
  });
  it('bounds the reconstructed delta object, not just its compressed instructions', async () => {
    await expect(
      inspect(pack(object(7, Uint8Array.of(1, 0xff, 0x7f))), {
        ARTIFACTS_BROWSE_MAX_OBJECT_BYTES: '64',
      })
    ).rejects.toMatchObject({ statusCode: 413 });
  });
  it('charges delta instructions as well as result bytes', async () => {
    await expect(
      inspect(pack(object(7, new Uint8Array(10)), object(7, new Uint8Array(10))), {
        ARTIFACTS_BROWSE_MAX_EXPANDED_BYTES: '19',
      })
    ).rejects.toMatchObject({ statusCode: 413 });
  });
  it('refuses malformed/truncated packs without echoing any content', async () => {
    const bytes = pack(object(3, Uint8Array.of(1, 2, 3)));
    await expect(inspect(bytes.subarray(0, bytes.length - 1))).rejects.toMatchObject({
      statusCode: 413,
    });
  });
  it('accounts clone and fetch against one shared operation allowance', async () => {
    const bytes = pack(object(3, new Uint8Array(1)));
    const budget = new ArtifactsBudget({
      ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES: String(bytes.length * 2 - 1),
    });
    const client: HttpClient = {
      request: async () => ({
        url: '',
        method: 'POST',
        statusCode: 200,
        statusMessage: '',
        headers: {},
        body: (async function* () {
          yield bytes;
        })(),
      }),
    };
    try {
      await budget.http(client).request({ url: '', method: 'POST' });
      await expect(budget.http(client).request({ url: '', method: 'POST' })).rejects.toMatchObject({
        statusCode: 413,
      });
    } finally {
      budget.close();
    }
  });
});

describe('operation admission and work bounds', () => {
  it('has a wall-clock deadline even before a timer gets a turn', () => {
    vi.useFakeTimers();
    const budget = new ArtifactsBudget({ ARTIFACTS_BROWSE_TIMEOUT_MS: '100' });
    vi.setSystemTime(Date.now() + 101);
    expect(() => budget.check()).toThrow('took too long');
    budget.close();
  });
  it('rejects overlap without retaining its timer; releases after failure', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const first = withArtifactsBudget(
      {} as Env,
      async () =>
        new Promise<void>((done) => {
          release = done;
        })
    );
    expect(vi.getTimerCount()).toBe(1);
    await expect(withArtifactsBudget({} as Env, async () => undefined)).rejects.toMatchObject({
      statusCode: 429,
    });
    expect(vi.getTimerCount()).toBe(1);
    release();
    await first;
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      withArtifactsBudget({} as Env, async () => {
        throw new Error('test');
      })
    ).rejects.toThrow('test');
    await expect(withArtifactsBudget({} as Env, async () => 'ok')).resolves.toBe('ok');
  });
  it('does not turn a swallowed guard into empty success', async () => {
    await expect(
      withArtifactsBudget({} as Env, async (budget) => {
        try {
          budget.refuse();
        } catch {
          /* Git may swallow filesystem errors */
        }
        return [];
      })
    ).rejects.toMatchObject({ statusCode: 413 });
  });
  it('bounds tree-DAG path expansion independently of pack size', () => {
    const budget = new ArtifactsBudget({ ARTIFACTS_BROWSE_MAX_OBJECTS: '2' });
    try {
      budget.visit('a');
      budget.visit('a/b');
      expect(() => budget.visit('a/b/c')).toThrow('size limit');
    } finally {
      budget.close();
    }
  });
  it('bounds aggregate path and diff bytes', () => {
    const budget = new ArtifactsBudget({
      ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES: '8',
      ARTIFACTS_BROWSE_MAX_DIFF_BYTES: '8',
    });
    try {
      budget.visit('abcd');
      expect(() => budget.visit('x')).toThrow('size limit');
    } finally {
      budget.close();
    }
    const diff = new ArtifactsBudget({ ARTIFACTS_BROWSE_MAX_DIFF_BYTES: '8' });
    try {
      diff.chargeDiff(8);
      expect(() => diff.chargeDiff(1)).toThrow('size limit');
    } finally {
      diff.close();
    }
  });
  it('bounds filesystem copies before writing and reclaims overwritten/deleted bytes', async () => {
    const fs = new MemoryFS(4);
    await fs.writeFile('/a', new Uint8Array(4));
    await expect(fs.writeFile('/b', new Uint8Array(1))).rejects.toThrow('byte limit');
    await fs.writeFile('/a', new Uint8Array(1));
    await fs.writeFile('/b', new Uint8Array(3));
    await fs.unlink('/a');
    await fs.writeFile('/c', new Uint8Array(1));
    expect((await fs.stat('/b')).size).toBe(3);
  });
});

describe('stalled response cancellation', () => {
  it('cancels a producer ignoring the fetch signal, returns408 and releases admission', async () => {
    const { createFetchHttpClient } = await import('../../src/repo-browse/fetch-http-client');
    const cancel = vi.fn();
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream({ cancel })));
    const client = createFetchHttpClient(fetchImpl as typeof fetch);
    await expect(
      withArtifactsBudget({ ARTIFACTS_BROWSE_TIMEOUT_MS: '20' } as Env, async (budget) => {
        await budget.http(client).request({ url: 'https://fixture.git', method: 'GET' });
      })
    ).rejects.toMatchObject({ statusCode: 408, error: 'REPO_BROWSE_TIMEOUT' });
    expect(cancel).toHaveBeenCalledOnce();
    await expect(withArtifactsBudget({} as Env, async () => 'released')).resolves.toBe('released');
  });
});

it('bounds stalled response headers, releases admission and cancels any late body', async () => {
  const { createFetchHttpClient } = await import('../../src/repo-browse/fetch-http-client');
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    finish = done;
  });
  const client = createFetchHttpClient(() => pending);
  await expect(
    withArtifactsBudget({ ARTIFACTS_BROWSE_TIMEOUT_MS: '20' } as Env, async (budget) => {
      await budget.http(client).request({ url: 'https://fixture.git' });
    })
  ).rejects.toMatchObject({ statusCode: 408 });
  await expect(withArtifactsBudget({} as Env, async () => 'released')).resolves.toBe('released');
  const cancel = vi.fn();
  finish(new Response(new ReadableStream({ cancel })));
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
});
