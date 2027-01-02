import { afterEach, describe, expect, it, vi } from 'vitest';

import { GcpProvider } from '../../src/gcp';

const target = {
  id: '1234567890123456789',
  location: 'us-central1-a',
  providerScope: 'test-project',
  labels: {
    managed: 'simple-agent-manager',
    installation: 'a'.repeat(32),
    env: 'staging',
    node: 'test-node',
    role: 'workspace',
    incarnation: 'test-incarnation',
  },
};
const requestId = 'c0d0e122-9d2f-4f2f-8d16-0d8c21f722c1';
const instance = {
  id: target.id,
  name: 'reusable-name',
  zone: 'zones/us-central1-a',
  status: 'RUNNING',
  machineType: 'zones/us-central1-a/machineTypes/e2-medium',
  creationTimestamp: '2027-01-02T00:00:00Z',
  networkInterfaces: [],
  labels: target.labels,
};
const operation = {
  name: 'operation-123',
  operationType: 'reset',
  targetId: target.id,
  status: 'PENDING',
  startTime: '2027-01-02T00:00:00Z',
};
const provider = () => new GcpProvider('test-project', async () => 'test-token');
const reply = (value: unknown) => new Response(JSON.stringify(value));
afterEach(() => vi.unstubAllGlobals());

describe('GCP reboot capability', () => {
  it('refuses operation tickets from another provider project without a network call', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      provider().getVMRebootStatus(
        JSON.stringify({
          v: 1,
          project: 'foreign-project',
          zone: target.location,
          id: target.id,
          operation: 'operation-123',
        })
      )
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    { ...operation, status: 'DONE', targetId: '999' },
    { ...operation, status: 'DONE', operationType: 'delete' },
    { ...operation, status: 'DONE', name: 'other-operation' },
    { ...operation, status: 'DONE', startTime: undefined },
    { ...operation, status: 'DONE', startTime: 'invalid' },
  ])('does not accept an unrelated or malformed completion record', async (value) => {
    const fetch = vi.fn().mockImplementation(async () => reply(value));
    vi.stubGlobal('fetch', fetch);
    await expect(
      provider().getVMRebootStatus(
        JSON.stringify({
          v: 1,
          project: target.providerScope,
          zone: target.location,
          id: target.id,
          operation: operation.name,
        })
      )
    ).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('resets the numeric identity once and separately observes its operation', async () => {
    const fetch = vi
      .fn()
      .mockImplementation(async (_url, init) =>
        reply(init?.method === 'POST' ? operation : instance)
      );
    vi.stubGlobal('fetch', fetch);
    const p = provider();
    const result = await p.requestVMReboot(target, requestId);
    expect(result.state).toBe('accepted');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      expect.stringContaining(`/instances/${target.id}`),
      expect.stringContaining(`/instances/${target.id}/reset?requestId=${requestId}`),
    ]);
    fetch.mockImplementation(async () => reply(operation));
    expect(await p.getVMRebootStatus(result.ticket)).toEqual({ state: 'pending' });
    fetch.mockImplementation(async () => reply({ ...operation, status: 'DONE' }));
    expect(await p.getVMRebootStatus(result.ticket)).toEqual({
      state: 'complete',
      startedAt: operation.startTime,
    });
    fetch.mockImplementation(async () =>
      reply({
        ...operation,
        status: 'DONE',
        error: { errors: [{ code: 'FAILED', message: 'reset failed' }] },
      })
    );
    expect(await p.getVMRebootStatus(result.ticket)).toEqual({
      state: 'failed',
      message: 'FAILED: reset failed',
    });
  });

  it.each([
    ['numeric id', { ...target, id: 'reusable-name' }],
    ['project', { ...target, providerScope: 'foreign-project' }],
    ['zone', { ...target, location: '../other-zone' }],
    ['ownership labels', { ...target, labels: {} }],
  ])('refuses invalid %s before network calls', async (_name, invalid) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(provider().requestVMReboot(invalid, requestId)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { ...instance, id: '999' },
    { ...instance, zone: 'zones/europe-west3-a' },
    { ...instance, status: 'TERMINATED' },
    ...Object.keys(target.labels).map((key) => ({
      ...instance,
      labels: { ...target.labels, [key]: 'foreign' },
    })),
  ])('refuses changed identity or ownership on the final read', async (changed) => {
    const fetch = vi.fn().mockImplementation(async () => reply(changed));
    vi.stubGlobal('fetch', fetch);
    await expect(provider().requestVMReboot(target, requestId)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.method).not.toBe('POST');
  });

  it('never retries or falls back to a name when the reset response is lost', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(reply(instance))
      .mockRejectedValue(new Error('connection lost'));
    vi.stubGlobal('fetch', fetch);
    await expect(provider().requestVMReboot(target, requestId)).rejects.toThrow('connection lost');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('honors cancellation after lookup without sending reset', async () => {
    const controller = new AbortController();
    const reason = new Error('test cancelled');
    const fetch = vi.fn().mockImplementation(async () => {
      controller.abort(reason);
      return reply(instance);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      provider().requestVMReboot(target, requestId, { signal: controller.signal })
    ).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ...operation, targetId: '999' },
    { ...operation, operationType: 'delete' },
    { ...operation, name: '../other' },
    { ...operation, status: 'MYSTERY' },
  ])('refuses an ambiguous operation', async (op) => {
    const fetch = vi.fn().mockResolvedValueOnce(reply(instance)).mockResolvedValue(reply(op));
    vi.stubGlobal('fetch', fetch);
    await expect(provider().requestVMReboot(target, requestId)).rejects.toThrow();
  });
});
