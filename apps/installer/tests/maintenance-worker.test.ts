import { expect, it, vi } from 'vitest';

import { SERVICE_VERSION_PLACEHOLDER } from '../scripts/build-service.mjs';
import { maintenanceServiceVersion } from '../src/maintenance-service.generated';
import { service, underTest } from './service-under-test';

it('routes the uploaded Worker through one durable owner coordinator', async () => {
  const worker = service.default as unknown as {
    fetch(request: Request, env: unknown): Promise<Response>;
  };
  const request = new Request('https://maintenance.example.com/');
  const response = new Response('durable coordinator');
  const fetch = vi.fn(async () => response);
  const idFromName = vi.fn(() => 'installation-owner');
  const get = vi.fn(() => ({ fetch }));
  expect(await worker.fetch(request, { MAINTENANCE: { idFromName, get } })).toBe(response);
  expect(idFromName).toHaveBeenCalledWith('owner');
  expect(get).toHaveBeenCalledWith('installation-owner');
  expect(fetch).toHaveBeenCalledWith(request);
});

it('labels /health with the receiving Worker’s own version beside the coordinator’s', async () => {
  const worker = service.default as unknown as {
    fetch(request: Request, env: unknown): Promise<Response>;
  };
  const fetch = vi.fn(async () => Response.json({ ok: true, version: 'coordinator-version' }));
  const env = { MAINTENANCE: { idFromName: () => 'owner', get: () => ({ fetch }) } };
  const health = await worker.fetch(new Request('https://maintenance.example.com/health'), env);
  expect(await health.json()).toEqual({ ok: true, version: 'coordinator-version' });
  expect(health.headers.get('X-SAM-Service-Worker-Version')).toBe(
    underTest === 'bundle' ? maintenanceServiceVersion : SERVICE_VERSION_PLACEHOLDER
  );
});
