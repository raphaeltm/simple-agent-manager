import { existsSync, readdirSync, readFileSync } from 'node:fs';

import { type BrowserContext, expect, type Page, test } from '@playwright/test';

import { assetPath, makeRelease, PagesServer, type Site } from './service-worker-pages-server';

/**
 * The built service worker (`dist/sw.js`) in a real browser, against a server that behaves like
 * the app's host. Releases are small made-up apps, except in the last test, which serves the real
 * build.
 *
 * Slowness is a server that has not answered yet, never a timer: "opened without waiting" means
 * the page rendered while the server was still holding the request.
 */

test.use({ serviceWorkers: 'allow' });

let server: PagesServer;
let origin: string;

async function startWith(site: Site): Promise<void> {
  server = new PagesServer(site);
  origin = await server.start();
}

test.afterEach(async () => {
  await server.stop();
});

/** Open `path` in a new tab, as a relaunch does; the service worker and its caches stay. */
async function open(context: BrowserContext, path: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${origin}${path}`, { waitUntil: 'commit' });
  return page;
}

async function expectScreen(page: Page, text: string): Promise<void> {
  await expect(page.locator('#root')).toHaveText(text);
}

async function cachedPaths(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const paths: string[] = [];
    for (const name of await caches.keys()) {
      for (const request of await (await caches.open(name)).keys()) {
        paths.push(new URL(request.url).pathname);
      }
    }
    return paths;
  });
}

async function readSaved(page: Page, entry: string): Promise<string> {
  return page.evaluate(async (path) => (await (await caches.match(path))?.text()) ?? 'none', entry);
}

/** Open the app again and wait until the worker has dealt with that answer too. */
async function openAgain(context: BrowserContext, path: string): Promise<Page> {
  const page = await open(context, path);
  const before = await readSaved(page, '/__sam/confirmed-at');
  await page.reload({ waitUntil: 'commit' });
  await expect.poll(() => readSaved(page, '/__sam/confirmed-at')).not.toBe(before);
  return page;
}

/** Which release the worker would show without the server. */
async function expectSaved(page: Page, release: string): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(async () => (await (await caches.match('/__sam/page'))?.text()) ?? 'none')
    )
    .toContain(assetPath('entry', release));
}

async function visit(context: BrowserContext, path: string, text: string): Promise<void> {
  const page = await open(context, path);
  await expectScreen(page, text);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.close();
}

/** Two visits: the first installs the worker, the second loads the chat script through it. */
async function useRelease(context: BrowserContext, release: string): Promise<void> {
  await visit(context, '/chat', `chat ${release}`);
  const page = await open(context, '/chat');
  await expectScreen(page, `chat ${release}`);
  await expectSaved(page, release);
  await expect.poll(() => cachedPaths(page)).toContain(assetPath('chat', release));
  await page.close();
}

test('one visit is enough to open any route offline', async ({ context }) => {
  await startWith(makeRelease('r1'));
  const page = await open(context, '/dashboard');
  await expectScreen(page, 'home r1');
  await expectSaved(page, 'r1');
  await page.close();

  server.offline = true;
  await expectScreen(await open(context, '/never-visited'), 'home r1');
});

test('a server that does not answer does not hold up the page', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  server.holdPages = true;
  const page = await open(context, '/chat');
  await expectScreen(page, 'chat r1');
  expect(server.heldPages).toBe(1);

  // The late answer is not wasted: it is what the next open shows.
  server.site = makeRelease('r2');
  server.answerPages();
  await expectSaved(page, 'r2');
  await expectScreen(page, 'chat r1');
  server.offline = true;
  await expectScreen(await open(context, '/chat'), 'chat r2');
});

test('a server that answers in time shows the new release at once', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  server.site = makeRelease('r2');
  await expectScreen(await open(context, '/chat'), 'chat r2');
});

test('after a release, offline pages name files that are on the device', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  server.site = makeRelease('r2', 'shared');
  const page = await open(context, '/dashboard');
  await expectScreen(page, 'home r2');
  await expectSaved(page, 'r2');

  server.offline = true;
  // Not opened since the release. Its script was fetched because r1's was on the device, and with
  // it the file that script now needs, which r1 did not have.
  await expectScreen(await open(context, '/chat'), 'chat r2');
  // Never opened in any release: the app starts, only that route's script is missing.
  await expectScreen(await open(context, '/inbox'), 'chunk error');
});

test('a tab one release behind keeps working', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');
  const oldTab = await open(context, '/dashboard');
  await expectScreen(oldTab, 'home r1');

  server.site = makeRelease('r2');
  const newTab = await open(context, '/dashboard');
  await expectSaved(newTab, 'r2');
  // Opening the new release more often does not make it its own predecessor.
  await openAgain(context, '/dashboard');

  // The host answers r1's script with index.html now, so it has to come from the device.
  await oldTab.evaluate('openRoute("chat")');
  await expectScreen(oldTab, 'chat r1');
});

test('a script the host no longer has does not reload into the same old page', async ({
  context,
}) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');
  server.holdPages = true;
  const page = await open(context, '/dashboard');
  await expectScreen(page, 'home r1');

  server.site = makeRelease('r2');
  await page.evaluate('void openRoute("inbox")');
  // The first open plus the reload, which must wait: r1 cannot show this route any more.
  await expect.poll(() => server.heldPages).toBe(2);
  await page.waitForTimeout(1_000);
  server.answerPages();
  await expectScreen(page, 'inbox r2');
});

test('dropping the saved page keeps the files other tabs still need', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');
  const other = await open(context, '/dashboard');
  const page = await open(context, '/dashboard');
  await expectScreen(other, 'home r1');
  await expectScreen(page, 'home r1');

  server.site = makeRelease('r2');
  await page.evaluate('void openRoute("inbox")');
  await expectScreen(page, 'inbox r2');
  await expectSaved(page, 'r2');
  await openAgain(context, '/dashboard');

  await other.evaluate('openRoute("chat")');
  await expectScreen(other, 'chat r1');
});

test('a full device still drops a saved page that names a missing file', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');
  const page = await open(context, '/dashboard');
  await expectScreen(page, 'home r1');
  const devtools = await context.newCDPSession(page);
  await devtools.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
  const canStore = () =>
    page.evaluate(async () => {
      const cache = await caches.open('full-device-check');
      return cache.put('/check', new Response('x')).then(
        () => true,
        () => false
      );
    });
  expect(await canStore()).toBe(false);

  const inbox = assetPath('inbox', 'r1');
  server.statuses.set(inbox, 404);
  await page.evaluate((path) => fetch(path).then((answer) => answer.status), inbox);
  await expect.poll(() => readSaved(page, '/__sam/page')).toBe('none');
});

test('a host that fails for a moment does not cost the saved page', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');
  const page = await open(context, '/dashboard');
  await expectScreen(page, 'home r1');

  const inbox = assetPath('inbox', 'r1');
  const load = () => page.evaluate((path) => fetch(path).then((answer) => answer.status), inbox);
  server.statuses.set(inbox, 503);
  expect(await load()).toBe(503);
  await page.waitForTimeout(500);
  expect(await readSaved(page, '/__sam/page')).toContain(assetPath('entry', 'r1'));

  server.statuses.set(inbox, 404);
  expect(await load()).toBe(404);
  await expect.poll(() => readSaved(page, '/__sam/page')).toBe('none');
});

test('a saved page the server has not confirmed for long waits for the server', async ({
  context,
}) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');
  const page = await open(context, '/dashboard');
  await expectScreen(page, 'home r1');
  await page.waitForTimeout(500);
  const confirmedDaysAgo = (days: number) =>
    page.evaluate(
      async (at) => {
        const shell = (await caches.keys()).find((name) => name.startsWith('sam-shell')) ?? '';
        await (await caches.open(shell)).put('/__sam/confirmed-at', new Response(String(at)));
      },
      Date.now() - days * 86_400_000
    );

  // This device cannot store the new release, however often it is opened.
  server.site = makeRelease('r2');
  server.broken.add(assetPath('chat', 'r2'));
  server.holdPages = true;
  await confirmedDaysAgo(6);
  await expectScreen(await open(context, '/dashboard'), 'home r1');

  // Also when the date is in the future, because the clock was set back.
  for (const days of [8, -1]) {
    await confirmedDaysAgo(days);
    server.holdPages = true;
    const held = server.heldPages;
    const late = await context.newPage();
    // Another address: Chrome holds back a second request for one that is still being answered.
    const opened = late.goto(`${origin}/late/${days}`);
    await expect.poll(() => server.heldPages).toBe(held + 1);
    await page.waitForTimeout(1_000);
    await expectScreen(page, 'home r1');
    expect(late.url()).toBe('about:blank');
    server.answerPages();
    await opened;
    await expectScreen(late, 'home r2');
  }

  // Without a connection the old release is still better than nothing.
  server.offline = true;
  await expectScreen(await open(context, '/chat'), 'chat r1');
});

test('a new worker is ready without waiting for a release to download', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  const site = new Map(makeRelease('r2'));
  site.set('/sw.js', `${String(site.get('/sw.js'))}\n// fixed`);
  server.site = site;
  server.stalled.add(assetPath('chat', 'r2'));
  const page = await open(context, '/dashboard');
  await expectScreen(page, 'home r2');
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const found = new Promise((resolve) => {
      if (registration.installing) resolve(undefined);
      registration.addEventListener('updatefound', resolve);
    });
    await registration.update();
    // The page registers the worker on load, so the update may already be over.
    await Promise.race([found, new Promise((resolve) => setTimeout(resolve, 500))]);
  });
  expect(server.requests.filter((path) => path === '/sw.js').length).toBeGreaterThan(1);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready;
        // It takes over from `waiting` once the old worker has finished its own downloads.
        return registration.installing === null && registration.waiting?.state;
      })
    )
    .toBe('installed');
});

test('a release that did not finish downloading is not used', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  server.site = makeRelease('r2');
  server.broken.add(assetPath('chat', 'r2'));
  const page = await open(context, '/dashboard');
  await expectScreen(page, 'home r2');
  await expect.poll(() => cachedPaths(page)).toContain(assetPath('entry', 'r2'));
  await page.close();

  server.offline = true;
  const offline = await open(context, '/chat');
  await expectScreen(offline, 'chat r1');
  await offline.close();

  // The next open with a connection finishes the job.
  server.offline = false;
  server.broken.clear();
  await expectSaved(await open(context, '/dashboard'), 'r2');
});

test('a saved page with a missing file is not shown', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');
  const page = await open(context, '/dashboard');
  await expectScreen(page, 'home r1');
  await page.waitForTimeout(500);
  const removeEntry = () =>
    page.evaluate(
      async (entry) => {
        const removed = await Promise.all(
          (await caches.keys()).map(async (name) => (await caches.open(name)).delete(entry))
        );
        return removed.includes(true);
      },
      assetPath('entry', 'r1')
    );
  expect(await removeEntry()).toBe(true);

  server.offline = true;
  const offline = await context.newPage();
  await offline.goto(`${origin}/dashboard`);
  await expect(offline.getByRole('heading', { name: "You're offline" })).toBeVisible();
  await offline.close();

  // Slow instead of offline: wait for the server rather than show a blank page.
  server.offline = false;
  server.holdPages = true;
  const slow = await context.newPage();
  const opened = slow.goto(`${origin}/dashboard`);
  await expect.poll(() => server.heldPages).toBe(1);
  await page.waitForTimeout(1_000);
  server.answerPages();
  await opened;
  await expectScreen(slow, 'home r1');
  // And that visit repaired it.
  await expect.poll(() => cachedPaths(slow)).toContain(assetPath('entry', 'r1'));
});

test('files of releases nothing uses are deleted', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');
  for (const release of ['r2', 'r3']) {
    server.site = makeRelease(release);
    const page = await open(context, '/dashboard');
    await expectSaved(page, release);
    await page.close();
  }

  const page = await open(context, '/dashboard');
  const releases = async () =>
    [
      ...new Set((await cachedPaths(page)).flatMap((path) => /-(r\d)_/.exec(path)?.[1] ?? [])),
    ].sort();
  await expect.poll(releases).toEqual(['r2', 'r3']);
  // One page per release, not one per address visited.
  expect((await cachedPaths(page)).filter((path) => !/\.\w+$/.test(path)).sort()).toEqual([
    '/__sam/confirmed-at',
    '/__sam/page',
    '/__sam/previous-page',
  ]);
});

test('sign-in and API pages only ever come from the server', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  server.offline = true;
  for (const path of [
    '/oauth/consent?code=1',
    '/device?user_code=1',
    '/setup',
    '/api/auth/x',
    '/cdn-cgi/trace',
    '/.well-known/openid-configuration',
  ]) {
    const page = await context.newPage();
    await expect(page.goto(`${origin}${path}`), path).rejects.toThrow(/net::ERR_/);
    await page.close();
  }
  // The same worker does serve an ordinary page.
  await expectScreen(await open(context, '/chat'), 'chat r1');
});

test('a server error page is shown but never saved', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  // An error answer can carry the app's own page, so the status has to decide.
  server.site = makeRelease('r2');
  server.pageStatus = 500;
  const page = await context.newPage();
  await page.goto(`${origin}/chat`);
  await expect(page.getByRole('heading', { name: 'Server error' })).toBeVisible();
  await page.waitForTimeout(500);

  server.offline = true;
  await expectScreen(await open(context, '/chat'), 'chat r1');
});

test('a redirected page is never saved', async ({ context }) => {
  await startWith(makeRelease('r1'));
  server.redirectRoot = true;
  // The first visit is not controlled yet, so only the install could save a page.
  const page = await open(context, '/dashboard');
  await expectScreen(page, 'home r1');
  await expect.poll(() => cachedPaths(page)).toContain('/offline.html');
  await page.waitForTimeout(500);
  expect(server.requests).toContain('/home');
  expect(await readSaved(page, '/__sam/page')).toBe('none');
});

test('reloading gets past a file whose download never finishes', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  server.site = makeRelease('r2');
  const chat = assetPath('chat', 'r2');
  server.stalled.add(chat);
  const page = await open(context, '/chat');
  await expect.poll(() => server.requests).toContain(chat);
  await page.waitForTimeout(500);
  await expectScreen(page, '');
  // The page and the download in the background share one request.
  expect(server.requests.filter((path) => path === chat)).toHaveLength(1);

  server.stalled.clear();
  await page.reload({ waitUntil: 'commit' });
  await expectScreen(page, 'chat r2');
});

test('reloading gets past a file the background download is stuck on', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  server.site = makeRelease('r2');
  const chat = assetPath('chat', 'r2');
  server.stalled.add(chat);
  await expectScreen(await open(context, '/dashboard'), 'home r2');
  await expect.poll(() => server.requests).toContain(chat);
  const page = await open(context, '/chat');
  await page.waitForTimeout(500);
  await expectScreen(page, '');

  server.stalled.clear();
  await page.reload({ waitUntil: 'commit' });
  await expectScreen(page, 'chat r2');
});

test('a slow download of an older release does not replace a newer one', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  server.site = makeRelease('r2');
  const chat = assetPath('chat', 'r2');
  server.stalled.add(chat);
  await expectScreen(await open(context, '/dashboard'), 'home r2');
  await expect.poll(() => server.requests).toContain(chat);

  server.site = makeRelease('r3');
  const page = await open(context, '/dashboard');
  await expectScreen(page, 'home r3');
  await expectSaved(page, 'r3');
  await expect.poll(() => cachedPaths(page)).not.toContain(assetPath('entry', 'r2'));

  server.answerStalled();
  await expect.poll(() => cachedPaths(page)).toContain(chat);
  await page.waitForTimeout(500);
  await expectSaved(page, 'r3');
  server.offline = true;
  await expectScreen(await open(context, '/dashboard'), 'home r3');
});

test('files on the device are not asked for again', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  server.requests.length = 0;
  const page = await open(context, '/chat');
  await expectScreen(page, 'chat r1');
  await page.waitForTimeout(500);
  expect(server.requests).toContain('/chat');
  expect(server.requests.filter((path) => path.startsWith('/assets/'))).toEqual([]);
});

test('the real build lists its files and starts offline on a route never opened', async ({
  context,
}) => {
  const files = readdirSync('dist/assets')
    .filter((file) => !file.endsWith('.map'))
    .map((file) => `/assets/${file}`);
  const site = new Map(
    ['/offline.html', '/sw.js', '/manifest.webmanifest', '/favicon.png', ...files]
      .concat(readdirSync('dist/icons').map((file) => `/icons/${file}`))
      .filter((file) => existsSync(`dist${file}`))
      .map((file): [string, Buffer] => [file, readFileSync(`dist${file}`)])
  );
  const html = readFileSync('dist/index.html', 'utf8');
  site.set('/', Buffer.from(html));
  const list = /<meta name="sam-release-files" content="([^"]+)">/.exec(html)?.[1] ?? '';
  const listed = JSON.parse(String(site.get(list))) as Record<string, string[]>;
  expect([...Object.keys(listed), list].sort()).toEqual(files.sort());
  const chat = Object.keys(listed).find((file) => file.startsWith('/assets/project-chat-')) ?? '';
  expect(listed[chat]?.length).toBeGreaterThan(10);
  expect(files).toEqual(expect.arrayContaining(Object.values(listed).flat()));
  // The worker recognizes a file in the next release by its name without this hash.
  expect(Object.keys(listed).filter((file) => !/-[\w-]{8}\.\w+$/.test(file))).toEqual([]);

  await startWith(site);
  const page = await open(context, '/');
  await expect
    .poll(() => page.evaluate(async () => Boolean(await caches.match('/__sam/page'))), {
      timeout: 10_000,
    })
    .toBe(true);
  // Installing downloads what the page itself needs, not the rest of the app.
  const named = [...html.matchAll(/"(\/assets\/[^"]+)"/g)].map((match) => match[1]);
  expect((await cachedPaths(page)).filter((path) => path.startsWith('/assets/')).sort()).toEqual(
    named.sort()
  );
  await page.close();

  server.offline = true;
  const offline = await open(context, '/inbox');
  // The app itself runs: this is its own message, with its own button.
  await expect(offline.getByText('Could not verify your session')).toBeVisible();
  await expect(offline.getByRole('heading', { name: "You're offline" })).toHaveCount(0);
});
