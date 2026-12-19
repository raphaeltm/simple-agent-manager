import { afterEach, describe, expect, it, vi } from 'vitest';

import { GcpProvider } from '../../src/gcp';
const labels = {
  managed: 'simple-agent-manager',
  node: 'abc',
  role: 'deployment',
  env: 'staging',
  installation: '0123456789abcdef0123456789abcdef',
  incarnation: 'inc-abc',
};
const instance = {
  id: '777',
  name: 'node-abc',
  zone: 'zones/us-central1-a',
  machineType: 'zones/us-central1-a/machineTypes/e2-medium',
  status: 'RUNNING',
  creationTimestamp: '2026-11-23T11:58:00Z',
  networkInterfaces: [],
  labels: { 'sam-managed': 'true', ...labels },
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe('exact GCP name recovery', () => {
  it('uses one unique name GET in the recorded zone, with no aggregated list', async () => {
    const fetch = vi.fn(async () => Response.json(instance));
    vi.stubGlobal('fetch', fetch);
    const p = new GcpProvider('project', async () => 'token');
    expect(await p.getVMByNameInLocation('node-abc', 'us-central1-a')).toMatchObject({ id: '777' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toContain('/zones/us-central1-a/instances/node-abc');
  });
  it('returns null on exact not-found', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { error: { code: 404, status: 'NOT_FOUND', message: 'not found' } },
          { status: 404 }
        )
      )
    );
    expect(
      await new GcpProvider('project', async () => 'token').getVMByNameInLocation(
        'node-abc',
        'us-central1-a'
      )
    ).toBeNull();
  });
  it.each([{ ...instance, name: 'node-foreign' }, { ...instance, zone: 'zones/us-east1-b' }, {}])(
    'rejects inconsistent/malformed identity',
    async (body) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(body))
      );
      await expect(
        new GcpProvider('project', async () => 'token').getVMByNameInLocation(
          'node-abc',
          'us-central1-a'
        )
      ).rejects.toThrow();
    }
  );
  it.each(['owned', 'foreign', 'missing'] as const)(
    'reconciles an accepted create after failed operation polling: %s',
    async (mode) => {
      let creates = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/global/firewalls'))
            return Response.json({ error: { code: 409, message: 'exists' } }, { status: 409 });
          if (url.endsWith('/instances')) {
            creates++;
            return Response.json({ name: 'op', status: 'PENDING' });
          }
          if (url.includes('/operations/'))
            return Response.json(
              { error: { code: 403, message: 'poll unavailable' } },
              { status: 403 }
            );
          if (url.includes('/instances/'))
            return mode === 'missing'
              ? Response.json({ error: { code: 404, message: 'missing' } }, { status: 404 })
              : Response.json(
                  mode === 'foreign'
                    ? { ...instance, labels: { ...instance.labels, installation: 'other' } }
                    : instance
                );
          if (url.includes('/machineTypes/'))
            return Response.json({ guestCpus: 2, memoryMb: 4096 });
          throw new Error('Unexpected request');
        })
      );
      const result = new GcpProvider('project', async () => 'token').createVM({
        name: 'node-abc',
        size: 'small',
        location: 'us-central1-a',
        userData: '',
        labels,
      });
      if (mode === 'owned')
        expect(await result).toMatchObject({ id: '777', labels: { role: 'deployment' } });
      else await expect(result).rejects.toThrow('poll unavailable');
      expect(creates).toBe(1);
    }
  );
});
