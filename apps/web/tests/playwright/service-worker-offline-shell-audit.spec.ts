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
    '/__sam/page',
    '/__sam/previous-page',
  ]);
});

test('sign-in and API pages only ever come from the server', async ({ context }) => {
  await startWith(makeRelease('r1'));
  await useRelease(context, 'r1');

  server.offline = true;
  for (const path of ['/oauth/consent?code=1', '/device?user_code=1', '/setup', '/api/auth/x']) {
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

  server.pageStatus = 500;
  const page = await context.newPage();
  await page.goto(`${origin}/chat`);
  await expect(page.getByRole('heading', { name: 'Server error' })).toBeVisible();
  await page.waitForTimeout(500);

  server.offline = true;
  await expectScreen(await open(context, '/chat'), 'chat r1');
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
  await expect(offline.locator('#root > *').first()).toBeAttached();
  await expect(offline.getByRole('heading', { name: "You're offline" })).toHaveCount(0);
});
