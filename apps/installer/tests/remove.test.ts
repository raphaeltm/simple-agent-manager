import { afterEach, describe, expect, it, vi } from 'vitest';

const capture = vi.hoisted(() => ({
  calls: [] as { path: string; method: string; authorization: string | null }[],
  run: vi.fn(() => ({ status: 0 })),
  logs: [] as string[],
}));
vi.mock('node:child_process', () => ({ spawnSync: capture.run }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  capture.calls = [];
  capture.logs = [];
  capture.run.mockReset();
  capture.run.mockImplementation(() => ({ status: 0 }));
});
const ACCOUNT = 'a'.repeat(32);
const ORIGIN = 'https://sam-installer-self-hosted.acme.workers.dev';
interface Client {
  client_id: string;
  client_name: string;
  client_uri: string;
}
interface Options {
  /** False when the installer Worker is already gone. */
  worker?: boolean;
  clients?: Client[];
  removeClient?: string;
  environment?: string;
  oauthDenied?: boolean;
  wranglerStatus?: number;
  /** BASE_DOMAIN in the environment of the removal. */
  baseDomain?: string;
  /** The account's workers.dev subdomain; null when the account has none. */
  subdomain?: string | null;
}
const ours: Client = {
  client_id: 'ours',
  client_name: 'sam-installer-self-hosted',
  client_uri: ORIGIN,
};
async function remove(options: Options = {}) {
  vi.spyOn(process, 'chdir').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    capture.logs.push(line);
  });
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'DEPLOY_TOKEN');
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', ACCOUNT);
  vi.stubEnv('INSTALLER_ENVIRONMENT', options.environment ?? '');
  vi.stubEnv('REMOVE_OAUTH_CLIENT', options.removeClient ?? '');
  vi.stubEnv('OAUTH_REGISTRATION_TOKEN', '');
  vi.stubEnv('BASE_DOMAIN', options.baseDomain ?? '');
  capture.run.mockImplementation(() => ({ status: options.wranglerStatus ?? 0 }));
  let clients = options.clients ?? [ours];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const method = init.method || 'GET';
      // The real API serves these only under this account, with a bearer token.
      if (!path.startsWith(`/client/v4/accounts/${ACCOUNT}/`))
        return Response.json({ success: false }, { status: 404 });
      if (new Headers(init.headers).get('Authorization') !== 'Bearer DEPLOY_TOKEN')
        return Response.json({ success: false }, { status: 401 });
      capture.calls.push({
        path,
        method,
        authorization: new Headers(init.headers).get('Authorization'),
      });
      if (path.endsWith('/settings')) {
        if (options.worker === false) return Response.json({ success: false }, { status: 404 });
        return Response.json({
          success: true,
          result: { bindings: [{ name: 'APP_ORIGIN', type: 'plain_text', text: ORIGIN }] },
        });
      }
      if (path.endsWith('/workers/subdomain'))
        return options.subdomain === null
          ? Response.json({ success: false }, { status: 404 })
          : Response.json({ success: true, result: { subdomain: options.subdomain ?? 'acme' } });
      if (path.includes('/oauth_clients')) {
        if (options.oauthDenied)
          return Response.json(
            { success: false, errors: [{ message: 'PRIVATE UPSTREAM BODY' }] },
            { status: 403 }
          );
        if (method === 'DELETE') {
          clients = clients.filter((client) => !path.endsWith(`/${client.client_id}`));
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: clients });
      }
      throw new Error('Unexpected removal API endpoint');
    })
  );
  await import('../scripts/remove.mjs');
}
const deleted = () =>
  capture.calls.filter((call) => call.method === 'DELETE').map((call) => call.path);
const wranglerArguments = () => capture.run.mock.calls.map((call) => (call as unknown[])[1]);
describe('removing an own-account installer', () => {
  it('deletes the installer Worker and keeps its OAuth client by default', async () => {
    await remove();
    expect(wranglerArguments()).toEqual([
      [
        expect.stringMatching(/\/node_modules\/wrangler\/bin\/wrangler\.js$/),
        'delete',
        '--name',
        'sam-installer-self-hosted',
        '--force',
      ],
    ]);
    expect(capture.calls.some((call) => call.path.includes('/oauth_clients'))).toBe(false);
    expect(capture.logs.join('\n')).toContain('Kept the OAuth client');
    expect(capture.logs.join('\n')).toContain('REMOVE_OAUTH_CLIENT=true');
  });
  it('deletes the OAuth client only when asked, and only this installer’s', async () => {
    await remove({
      removeClient: 'true',
      clients: [
        ours,
        // Same name on another address, and another installer: neither is this one.
        {
          client_id: 'elsewhere',
          client_name: 'sam-installer-self-hosted',
          client_uri: 'https://install.example.com',
        },
        { client_id: 'staging', client_name: 'sam-installer-staging', client_uri: ORIGIN },
      ],
    });
    expect(deleted()).toEqual([`/client/v4/accounts/${ACCOUNT}/oauth_clients/ours`]);
    expect(capture.run).toHaveBeenCalledOnce();
  });
  it.each(['1', 'yes', 'TRUE'])(
    'does not treat %s as a request to delete the client',
    async (value) => {
      await remove({ removeClient: value });
      expect(capture.run).toHaveBeenCalledOnce();
      expect(deleted()).toEqual([]);
    }
  );
  it('is safe to run again once the Worker is gone', async () => {
    await remove({ worker: false });
    expect(capture.run).not.toHaveBeenCalled();
    expect(capture.logs.join('\n')).toContain(
      'No installer Worker named sam-installer-self-hosted'
    );
  });
  const elsewhere: Client = {
    client_id: 'elsewhere',
    client_name: 'sam-installer-self-hosted',
    client_uri: 'https://install.example.com',
  };
  it('still removes the leftover client after the Worker is gone, by the address a deploy would use', async () => {
    await remove({ worker: false, removeClient: 'true' });
    expect(deleted()).toEqual([`/client/v4/accounts/${ACCOUNT}/oauth_clients/ours`]);
  });
  it('a repeat run never deletes a same-named client registered for another address', async () => {
    // The first run deleted the Worker and its own client and left this one alone. Run
    // again, the name is all that is left to go by, and the name is not enough.
    await remove({ worker: false, removeClient: 'true', clients: [elsewhere] });
    expect(deleted()).toEqual([]);
    expect(capture.logs.join('\n')).toContain('No OAuth client named sam-installer-self-hosted');
    expect(capture.logs.join('\n')).toContain(
      'Left 1 OAuth client(s) named sam-installer-self-hosted registered for another address (https://install.example.com)'
    );
  });
  it('control: with the Worker gone, the client at the address a deploy would use is still removed', async () => {
    await remove({ worker: false, removeClient: 'true', clients: [ours, elsewhere] });
    expect(deleted()).toEqual([`/client/v4/accounts/${ACCOUNT}/oauth_clients/ours`]);
    expect(capture.logs.join('\n')).toContain('Left 1 OAuth client(s)');
  });
  it('with BASE_DOMAIN and no Worker, removes only the client at install.<domain>', async () => {
    await remove({
      worker: false,
      removeClient: 'true',
      baseDomain: 'example.com',
      clients: [ours, elsewhere],
    });
    expect(deleted()).toEqual([`/client/v4/accounts/${ACCOUNT}/oauth_clients/elsewhere`]);
    // The account's workers.dev subdomain is not needed, so it is not asked for.
    expect(capture.calls.some((call) => call.path.endsWith('/workers/subdomain'))).toBe(false);
  });
  it('with no Worker and no way to know its address, deletes no client and says which remain', async () => {
    await remove({ worker: false, removeClient: 'true', subdomain: null, clients: [ours] });
    expect(deleted()).toEqual([]);
    expect(capture.logs.join('\n')).toContain(`registered for another address (${ORIGIN})`);
  });
  it('refuses a BASE_DOMAIN that is not a domain before touching the account', async () => {
    await expect(remove({ baseDomain: 'https://example.com' })).rejects.toThrow(
      'BASE_DOMAIN is not a valid domain'
    );
    expect(capture.calls).toEqual([]);
  });
  it('checks OAuth access before deleting the Worker, and names the permission', async () => {
    await expect(remove({ removeClient: 'true', oauthDenied: true })).rejects.toThrow(
      '"OAuth Client Write"'
    );
    expect(capture.run).not.toHaveBeenCalled();
  });
  it('acts on the named environment and never on an installation service', async () => {
    await remove({
      environment: 'staging',
      removeClient: 'true',
      clients: [{ client_id: 'staging', client_name: 'sam-installer-staging', client_uri: ORIGIN }],
    });
    expect(wranglerArguments()[0]).toEqual(
      expect.arrayContaining(['delete', '--name', 'sam-installer-staging'])
    );
    for (const call of capture.calls) expect(call.path).not.toContain('sam-maintenance');
    expect(capture.logs.join('\n')).toContain(
      'Installations made with this installer were not changed'
    );
  });
  it('a failed Worker deletion leaves the OAuth client alone', async () => {
    await expect(remove({ removeClient: 'true', wranglerStatus: 1 })).rejects.toThrow(
      'Wrangler command failed'
    );
    expect(capture.run).toHaveBeenCalledOnce();
    expect(deleted()).toEqual([]);
  });
  it('requires a token and account ID', async () => {
    vi.spyOn(process, 'chdir').mockImplementation(() => {});
    vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', ACCOUNT);
    await expect(import('../scripts/remove.mjs')).rejects.toThrow('CLOUDFLARE_API_TOKEN');
  });
});
