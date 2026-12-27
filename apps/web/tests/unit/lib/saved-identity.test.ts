import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HINT_KEY = 'sam-identity-hint:v1';
const DAY_MS = 24 * 60 * 60 * 1000;
const removePersistedQueryCache = vi.fn((_namespace: string) => Promise.resolve(true));

vi.mock('../../../src/lib/query-persistence', () => ({ removePersistedQueryCache }));

/** A fresh page load at `path`, in the installed app unless told otherwise. */
async function openApp(path: string, { installed = true, iosHomeScreen = false, mode = '' } = {}) {
  vi.resetModules();
  Object.defineProperty(navigator, 'standalone', { configurable: true, value: iosHomeScreen });
  vi.stubEnv('VITE_CHAT_PAINT_BEFORE_AUTH', mode);
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({ matches: installed && query === '(display-mode: standalone)' }))
  );
  window.history.replaceState(null, '', path);
  const identity = await import('../../../src/lib/saved-identity');
  const { requestsHeld, releaseRequests } = await import('../../../src/lib/request-gate');
  closeGate = releaseRequests;
  return { ...identity, requestsHeld };
}
let closeGate: () => void = () => undefined;

function storeHint(hint: unknown): void {
  localStorage.setItem(HINT_KEY, JSON.stringify(hint));
}
const recentHint = () => ({ id: 'user-1', name: 'Ada', resolvedAt: Date.now() - 1000 });

describe('saved identity', () => {
  beforeEach(() => {
    localStorage.clear();
    removePersistedQueryCache.mockClear();
  });
  afterEach(() => {
    closeGate();
    Reflect.deleteProperty(navigator, 'standalone');
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('starts on a chat in the installed app, with the barrier closed', async () => {
    storeHint(recentHint());
    const app = await openApp('/projects/p1/chat/s1');
    app.startSavedIdentity();
    expect(app.requestsHeld()).toBe(true);
    app.confirmSavedIdentity();
    expect(app.requestsHeld()).toBe(false);
  });

  it('starts on an iPhone home screen, which reports itself with its own flag', async () => {
    storeHint(recentHint());
    const app = await openApp('/projects/p1/chat/s1', { installed: false, iosHomeScreen: true });
    app.startSavedIdentity();
    expect(app.requestsHeld()).toBe(true);
  });

  it.each([
    ['another page', '/projects/p1/settings', {}],
    ['the chat list', '/projects/p1/chat', {}],
    ['a browser tab', '/projects/p1/chat/s1', { installed: false }],
    ['the feature turned off', '/projects/p1/chat/s1', { mode: 'never' }],
  ])('does not start for %s', async (_name, path, options) => {
    storeHint(recentHint());
    const app = await openApp(path, options);
    app.startSavedIdentity();
    expect(app.requestsHeld()).toBe(false);
  });

  it.each([
    ['missing', null],
    ['not a record', 'user-1'],
    ['without an id', { name: 'Ada', resolvedAt: Date.now() }],
    ['without a date', { id: 'user-1' }],
    ['too old', { ...recentHint(), resolvedAt: Date.now() - DAY_MS - 1000 }],
    ['from the future', { ...recentHint(), resolvedAt: Date.now() + 60_000 }],
  ])('does not use a hint that is %s', async (_name, hint) => {
    if (hint !== null) storeHint(hint);
    const app = await openApp('/projects/p1/chat/s1');
    app.startSavedIdentity();
    expect(app.requestsHeld()).toBe(false);
  });

  it('remembers an id and a name, in the installed app only', async () => {
    const user = { id: 'user-1', name: 'Ada', email: 'ada@example.com', role: 'superadmin' };
    const tab = await openApp('/', { installed: false });
    tab.rememberIdentity(user);
    expect(localStorage.getItem(HINT_KEY)).toBeNull();

    const app = await openApp('/');
    app.rememberIdentity(user);
    const hint = JSON.parse(localStorage.getItem(HINT_KEY) ?? '{}') as Record<string, unknown>;
    expect(hint).toEqual({ id: 'user-1', name: 'Ada', resolvedAt: expect.any(Number) as number });
  });

  it("deletes the previous user's saved copy when somebody else, or nobody, is signed in", async () => {
    const app = await openApp('/');
    storeHint(recentHint());
    app.rememberIdentity({ id: 'user-1', name: 'Ada' });
    await vi.dynamicImportSettled();
    expect(removePersistedQueryCache).not.toHaveBeenCalled();

    app.rememberIdentity({ id: 'user-2', name: 'Bob' });
    await vi.waitFor(() => expect(removePersistedQueryCache).toHaveBeenCalledWith('user:user-1'));
    await vi.waitFor(() => expect(localStorage.getItem(HINT_KEY)).toContain('user-2'));

    app.rememberIdentity(null);
    await vi.waitFor(() => expect(removePersistedQueryCache).toHaveBeenCalledWith('user:user-2'));
    await vi.waitFor(() => expect(localStorage.getItem(HINT_KEY)).toBeNull());
  });

  it('repeats a deletion that was interrupted', async () => {
    storeHint(recentHint());
    removePersistedQueryCache.mockReturnValueOnce(new Promise(() => undefined));
    const closed = await openApp('/');
    closed.rememberIdentity(null);
    await vi.waitFor(() => expect(removePersistedQueryCache).toHaveBeenCalledTimes(1));
    // Too old to be used, and without the name.
    expect(localStorage.getItem(HINT_KEY)).toBe('{"id":"user-1","name":null,"resolvedAt":0}');

    const reopened = await openApp('/projects/p1/chat/s1');
    reopened.startSavedIdentity();
    expect(reopened.requestsHeld()).toBe(false);
    reopened.rememberIdentity(null);
    await vi.waitFor(() => expect(removePersistedQueryCache).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(localStorage.getItem(HINT_KEY)).toBeNull());
  });

  it('repeats a failed deletion also after somebody else signed in', async () => {
    storeHint(recentHint());
    removePersistedQueryCache.mockResolvedValueOnce(false);
    const app = await openApp('/');
    app.rememberIdentity({ id: 'user-2', name: 'Bob' });
    await vi.waitFor(() => expect(removePersistedQueryCache).toHaveBeenCalledTimes(1));
    await vi.dynamicImportSettled();
    expect(localStorage.getItem(HINT_KEY)).toBe('{"id":"user-1","name":null,"resolvedAt":0}');

    app.rememberIdentity({ id: 'user-2', name: 'Bob' });
    await vi.waitFor(() => expect(localStorage.getItem(HINT_KEY)).toContain('user-2'));
    expect(removePersistedQueryCache.mock.calls).toEqual([['user:user-1'], ['user:user-1']]);
  });

  it('remembers who the latest answer names, also when it came during a deletion', async () => {
    storeHint(recentHint());
    const app = await openApp('/dashboard');
    let finish: (deleted: boolean) => void = () => undefined;
    removePersistedQueryCache.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    app.rememberIdentity({ id: 'user-2', name: 'Grace' });
    await vi.waitFor(() => expect(removePersistedQueryCache).toHaveBeenCalledTimes(1));
    // Refused before the first user's copy is gone.
    app.rememberIdentity(null);
    finish(true);
    await vi.waitFor(() => expect(localStorage.getItem(HINT_KEY)).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(localStorage.getItem(HINT_KEY)).toBeNull();
  });

  it('remembers nobody when the user signs out before the deletion is done', async () => {
    let finish: (deleted: boolean) => void = () => undefined;
    storeHint(recentHint());
    removePersistedQueryCache.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const app = await openApp('/');
    app.rememberIdentity({ id: 'user-2', name: 'Bob' });
    await vi.waitFor(() => expect(removePersistedQueryCache).toHaveBeenCalledTimes(1));
    app.forgetIdentity();
    finish(true);
    await vi.dynamicImportSettled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(localStorage.getItem(HINT_KEY)).toBeNull();
  });

  it('reads a chat address, and nothing that only looks like one', async () => {
    const { chatOfPath } = await openApp('/');
    expect(chatOfPath('/projects/p%201/chat/chat_cron-1/')).toEqual({
      projectId: 'p 1',
      sessionId: 'chat_cron-1',
    });
    expect(chatOfPath('/projects/p1/chat/s1/files')).toBeNull();
    expect(chatOfPath('/projects/p1/chat/%')).toBeNull();
  });
});
