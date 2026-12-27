/// <reference lib="webworker" />

// Cast self to ServiceWorkerGlobalScope for proper typing.
// The default WebWorker lib types self as WorkerGlobalScope which lacks
// service worker APIs (skipWaiting, clients, install/activate/fetch events).
const sw = self as unknown as ServiceWorkerGlobalScope;

/** Set at build time from VITE_SW_NAVIGATION_TIMEOUT_MS (vite.config.ts). */
declare const __SW_NAVIGATION_TIMEOUT_MS__: number;
/** Set at build time from VITE_SW_SAVED_PAGE_MAX_AGE_MS (vite.config.ts). */
declare const __SW_SAVED_PAGE_MAX_AGE_MS__: number;

const SHELL_CACHE = 'sam-shell-v4';
const RUNTIME_CACHE = 'sam-runtime-v4';
const OFFLINE_URL = '/offline.html';
/** The saved page: index.html of a release whose files are all in RUNTIME_CACHE. */
const SAVED_PAGE = '/__sam/page';
/** The page saved before it. Never served; its files are kept for tabs still running it. */
const PREVIOUS_PAGE = '/__sam/previous-page';
/** When the server last answered with the release of the saved page. */
const CONFIRMED_AT = '/__sam/confirmed-at';
/** How many files of a new release are fetched at a time in the background. */
const PARALLEL_DOWNLOADS = 6;
const STATIC_FILES: string[] = [
  '/manifest.webmanifest',
  '/favicon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
];
/** Sign-in, consent and API pages: always the server's own answer, never the saved page. */
const SERVER_ONLY_PATHS = /^\/(?:api|oauth|device|setup|cdn-cgi|\.well-known)(?:\/|$)/;
const ASSET_PREFIX = '/assets/';
let pushSubscriptionRefreshSuppressed = false;

sw.addEventListener('install', (event: ExtendableEvent) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await cache.addAll(STATIC_FILES);
      // Cloudflare Pages redirects this address, and a browser refuses a redirected answer for a
      // page open, so only the body is kept.
      const offline = await fetch(OFFLINE_URL);
      if (!offline.ok) throw new Error(`No offline page: ${offline.status}`);
      await cache.put(
        OFFLINE_URL,
        new Response(await offline.blob(), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      );
      // On a first install only, and best effort: otherwise the next page open does it. A later
      // worker may be the fix for this one, so it must not wait for a release to download.
      if (!(await cache.match(CONFIRMED_AT))) await fetch('/').then(savePage).catch(ignore);
    })()
  );
  sw.skipWaiting();
});

sw.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== SHELL_CACHE && key !== RUNTIME_CACHE)
            .map((key) => caches.delete(key))
        )
      )
  );
  sw.clients.claim();
});

sw.addEventListener('fetch', (event: FetchEvent) => {
  const request = event.request;

  if (request.method !== 'GET') {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== sw.location.origin) {
    return;
  }

  if (request.mode === 'navigate') {
    if (SERVER_ONLY_PATHS.test(url.pathname)) return;
    const network = fetch(request);
    // Clone before the page starts reading the body.
    const copy = network.then((response) => response.clone());
    event.waitUntil(copy.then(savePage).catch(ignore));
    event.respondWith(openPage(network));
    return;
  }

  if (url.pathname.startsWith(ASSET_PREFIX)) {
    event.respondWith(serveAsset(event, url.pathname));
    return;
  }

  if (['script', 'style', 'font', 'image'].includes(request.destination)) {
    event.respondWith(staleWhileRevalidate(request));
  }
});

interface DeclarativePushPayload {
  web_push: 8030;
  notification: {
    title: string;
    body?: string;
    navigate: string;
    app_badge?: string;
    actions?: Array<{ action: string; title: string; navigate: string }>;
  };
}

sw.addEventListener('push', (event: PushEvent) => {
  const data = event.data;
  if (!data) return;
  event.waitUntil(
    (async () => {
      const payload = data.json() as DeclarativePushPayload;
      if (payload.web_push !== 8030 || !payload.notification?.title) return;
      const navigate = safeAppUrl(payload.notification.navigate);
      const actionNavigate = Object.fromEntries(
        (payload.notification.actions ?? []).map((action) => [
          action.action,
          safeAppUrl(action.navigate),
        ])
      );
      const options = {
        body: payload.notification.body,
        icon: '/icons/icon-192.png',
        badge: '/icons/icon-192.png',
        data: { navigate, actionNavigate },
        actions: payload.notification.actions?.map((action) => ({
          action: action.action,
          title: action.title,
        })),
      } as NotificationOptions & { actions?: Array<{ action: string; title: string }> };
      await sw.registration.showNotification(payload.notification.title, options);
    })()
  );
});

sw.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const payload = event.notification.data as
        | {
            navigate?: unknown;
            actionNavigate?: Record<string, unknown>;
          }
        | undefined;
      const actionTarget =
        event.action && typeof payload?.actionNavigate?.[event.action] === 'string'
          ? payload.actionNavigate[event.action]
          : payload?.navigate;
      const target = safeAppUrl(typeof actionTarget === 'string' ? actionTarget : '/');
      const windows = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const exact = windows.find((client) => client.url === target);
      if (exact && 'focus' in exact) {
        await (exact as WindowClient).focus();
        return;
      }
      const existing = windows.find((client) => new URL(client.url).origin === sw.location.origin);
      if (existing && 'navigate' in existing && 'focus' in existing) {
        await (existing as WindowClient).navigate(target);
        await (existing as WindowClient).focus();
        return;
      }
      await sw.clients.openWindow(target);
    })()
  );
});

sw.addEventListener('pushsubscriptionchange', (event: PushSubscriptionChangeEvent) => {
  if (pushSubscriptionRefreshSuppressed) return;
  event.waitUntil(refreshPushSubscription(event.oldSubscription));
});

sw.addEventListener('message', (event: ExtendableMessageEvent) => {
  const message = event.data as { type?: unknown } | null;
  if (message?.type === 'push-subscription-revoked') {
    pushSubscriptionRefreshSuppressed = true;
  } else if (message?.type === 'push-subscription-enabled') {
    pushSubscriptionRefreshSuppressed = false;
  }
});

function safeAppUrl(value: string): string {
  try {
    const url = new URL(value, sw.location.origin);
    return url.origin === sw.location.origin ? url.toString() : `${sw.location.origin}/`;
  } catch {
    return `${sw.location.origin}/`;
  }
}

function apiOrigin(): string {
  const url = new URL(sw.location.origin);
  if (url.hostname.startsWith('app.')) url.hostname = `api.${url.hostname.slice(4)}`;
  return url.origin;
}

function base64UrlBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value
    .replaceAll('-', '+')
    .replaceAll('_', '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function refreshPushSubscription(oldSubscription: PushSubscription | null): Promise<void> {
  const origin = apiOrigin();
  const configResponse = await fetch(`${origin}/api/config/vapid-public-key`, {
    credentials: 'include',
  });
  if (!configResponse.ok) return;
  const config = (await configResponse.json()) as { publicKey?: string | null };
  if (!config.publicKey) return;
  const subscription = await sw.registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: base64UrlBytes(config.publicKey),
  });
  await fetch(`${origin}/api/notifications/push/subscriptions`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(subscription.toJSON()),
  });
  if (oldSubscription && oldSubscription.endpoint !== subscription.endpoint) {
    await fetch(`${origin}/api/notifications/push/subscriptions`, {
      method: 'DELETE',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: oldSubscription.endpoint }),
    });
  }
}

function ignore(): void {}

function isHtml(response: Response): boolean {
  return (response.headers.get('Content-Type') ?? '').includes('text/html');
}

/**
 * The server's page if it answers within the timeout, otherwise the saved one.
 *
 * Every route is the same index.html, so one saved copy serves them all. Without a usable saved
 * page this waits for the server, however long that takes. So does a saved page the server has not
 * confirmed for a while: the device was away for many releases, or cannot store the new one. Then
 * the saved page is only for when there is no server at all.
 */
async function openPage(network: Promise<Response>): Promise<Response> {
  const saved = usableSavedPage().catch(ignore);
  const recent = isSavedPageRecent().catch(ignore);
  const timeout = new Promise<void>((resolve) => {
    setTimeout(resolve, __SW_NAVIGATION_TIMEOUT_MS__);
  });
  const answer = await Promise.race([network.catch(ignore), timeout]);
  if (answer) return answer;

  const page = await saved;
  if (page && (await recent)) return page;

  try {
    return await network;
  } catch {
    if (page) return page;
    const offline = await caches.match(OFFLINE_URL);
    return (
      offline ??
      new Response('Offline', {
        status: 503,
        statusText: 'Offline',
        headers: { 'Content-Type': 'text/plain' },
      })
    );
  }
}

/** The saved page, unless a file it needs to start is missing: that would be a blank screen. */
async function usableSavedPage(): Promise<Response | undefined> {
  const page = await (await caches.open(SHELL_CACHE)).match(SAVED_PAGE);
  if (!page) return undefined;
  const cached = await cachedAssets();
  return filesNamedBy(await page.clone().text()).every((file) => cached.has(file))
    ? page
    : undefined;
}

async function isSavedPageRecent(): Promise<boolean> {
  const confirmed = await (await caches.open(SHELL_CACHE)).match(CONFIRMED_AT);
  if (!confirmed) return false;
  const age = Date.now() - Number(await confirmed.text());
  // A date in the future means the clock moved: its real age is unknown.
  return age >= 0 && age < __SW_SAVED_PAGE_MAX_AGE_MS__;
}

async function cachedAssets(): Promise<Set<string>> {
  const keys = await (await caches.open(RUNTIME_CACHE)).keys();
  return new Set(
    keys.map((key) => new URL(key.url).pathname).filter((path) => path.startsWith(ASSET_PREFIX))
  );
}

/** The files index.html names itself: entry script, its imports, styles and the release list. */
function filesNamedBy(html: string): string[] {
  return [...html.matchAll(/(?:src|href|content)="(\/assets\/[^"]+)"/g)].flatMap(
    (match) => match[1] ?? []
  );
}

/** Every file of a release, with the files each one cannot run without (vite.config.ts). */
type ReleaseFiles = Map<string, string[]>;

/**
 * The file that lists the release's files. Its name contains a hash of that list, so it also
 * identifies the release. The page's text does not: Cloudflare adds something different to it on
 * every request.
 */
function releaseListOf(html: string): string | undefined {
  return /<meta name="sam-release-files" content="([^"]+)"/.exec(html)?.[1];
}

/** The files of the release `html` belongs to, or undefined if the page does not say. */
async function releaseFiles(html: string): Promise<ReleaseFiles | undefined> {
  const list = releaseListOf(html);
  if (!list) return undefined;
  const response = await (await caches.open(RUNTIME_CACHE)).match(list);
  if (!response) return undefined;
  const files = (await response.json()) as Record<string, string[]>;
  return new Map([[list, []], ...Object.entries(files)]);
}

/** `/assets/project-chat-BsBWv60x.js` → `/assets/project-chat.js`: the same file in any release. */
function nameWithoutHash(path: string): string {
  return path.replace(/-[\w-]{8}(?=\.\w+$)/, '');
}

/**
 * Make `response` the saved page, once everything it needs is on the device.
 *
 * "Everything" is the files the page names plus this release's version of each file the device
 * already has, with whatever those need, so a chat that opened offline yesterday still does after
 * a release. Until the last one is stored the older page, whose files are all still here, stays
 * the saved one. An interrupted save picks up where it stopped on the next page open.
 */
async function savePage(response: Response): Promise<void> {
  if (!response.ok || response.redirected || !isHtml(response)) return;
  const html = await response.clone().text();
  const release = releaseListOf(html);
  if (!release) return;

  const shell = await caches.open(SHELL_CACHE);
  const saved = await usableSavedPage();
  if (saved && releaseListOf(await saved.text()) === release) {
    await putSavedPage(shell, response);
    return;
  }

  await Promise.all(filesNamedBy(html).map((file) => storeAsset(file)));
  const files = await releaseFiles(html);
  if (!files) return;

  const cached = await cachedAssets();
  const older = [...cached].filter((file) => !files.has(file));
  const names = new Set(older.map(nameWithoutHash));
  const wanted = new Set([...files.keys()].filter((file) => names.has(nameWithoutHash(file))));
  // A Set hands out entries added while it is being walked, so this follows imports of imports.
  for (const file of wanted) files.get(file)?.forEach((need) => wanted.add(need));
  const missing = [...wanted].filter((file) => !cached.has(file));
  const download = async () => {
    for (let file = missing.shift(); file; file = missing.shift()) await storeAsset(file, 'low');
  };
  // Waiting for all of them, also after a failure, keeps the browser from stopping the worker while
  // the others are still downloading.
  await Promise.allSettled(Array.from({ length: PARALLEL_DOWNLOADS }, download));
  // One may have failed, or a newer release was saved meanwhile and its files kept instead of these.
  const stored = await cachedAssets();
  if (![...filesNamedBy(html), ...wanted].every((file) => stored.has(file))) return;

  const replaced = await shell.match(SAVED_PAGE);
  if (replaced && releaseListOf(await replaced.clone().text()) !== release) {
    await shell.put(PREVIOUS_PAGE, replaced);
  }
  await putSavedPage(shell, response);
  await deleteUnusedAssets(files);
}

async function putSavedPage(shell: Cache, response: Response): Promise<void> {
  await shell.put(SAVED_PAGE, response);
  await shell.put(CONFIRMED_AT, new Response(String(Date.now())));
}

/** Drop files that belong to neither the saved release nor the one before it. */
async function deleteUnusedAssets(savedFiles: ReleaseFiles): Promise<void> {
  const previous = await (await caches.open(SHELL_CACHE)).match(PREVIOUS_PAGE);
  const previousFiles = previous && (await releaseFiles(await previous.text()));
  const cache = await caches.open(RUNTIME_CACHE);
  for (const file of await cachedAssets()) {
    if (!savedFiles.has(file) && !previousFiles?.has(file)) await cache.delete(file);
  }
}

interface AssetDownload {
  response: Promise<Response>;
  stored: Promise<void>;
  /** A page is waiting for it. */
  forPage: boolean;
}
/**
 * Shared so a page and `savePage` asking for the same file download it once. Two pages do not share
 * one: the second is often a reload because the first never got its answer.
 */
const downloads = new Map<string, AssetDownload>();

/**
 * Asset names contain a hash of their content, so a stored file is never out of date. Asking the
 * server about it again is worse than wasteful: once a release has replaced the file, the server
 * answers with index.html and status 200, which must not be stored as a script.
 */
function downloadAsset(
  path: string,
  { forPage = false, priority = 'auto' as RequestPriority } = {}
): AssetDownload {
  const running = downloads.get(path);
  if (running && !(forPage && running.forPage)) {
    running.forPage ||= forPage;
    return running;
  }
  // The browser's own cache would hold this request back until the unanswered one ends.
  const response = fetch(path, { priority, cache: running ? 'no-store' : 'default' });
  const stored = response
    .then(async (answer) => {
      if (answer.status !== 200 || isHtml(answer)) {
        const gone = answer.status === 404 || (answer.status === 200 && isHtml(answer));
        if (gone) await forgetPageNaming(path);
        throw new Error(`Not on the server: ${path}`);
      }
      await (await caches.open(RUNTIME_CACHE)).put(path, answer.clone());
    })
    .finally(() => {
      if (downloads.get(path) === download) downloads.delete(path);
    });
  stored.catch(ignore);
  const download: AssetDownload = { response, stored, forPage };
  downloads.set(path, download);
  return download;
}

async function storeAsset(path: string, priority?: RequestPriority): Promise<void> {
  if (await (await caches.open(RUNTIME_CACHE)).match(path, { ignoreVary: true })) return;
  await downloadAsset(path, { priority }).stored;
}

/**
 * The server no longer has `path`, so a page that needs it cannot finish loading. The app reloads
 * itself when that happens (lib/lazy-with-retry.ts); without this a slow connection would answer
 * the reload with the same page. Other tabs may still run that release, so its files are kept.
 */
async function forgetPageNaming(path: string): Promise<void> {
  const shell = await caches.open(SHELL_CACHE);
  const page = await shell.match(SAVED_PAGE);
  if (!page || !(await releaseFiles(await page.clone().text()))?.has(path)) return;
  // On a full device this copy cannot be stored; the page still has to go.
  await shell.put(PREVIOUS_PAGE, page).catch(ignore);
  await shell.delete(SAVED_PAGE);
}

async function serveAsset(event: FetchEvent, path: string): Promise<Response> {
  const cached = await (await caches.open(RUNTIME_CACHE)).match(path, { ignoreVary: true });
  if (cached) return cached;
  const download = downloadAsset(path, { forPage: true });
  event.waitUntil(download.stored.catch(ignore));
  try {
    const answer = await download.response;
    // The app reloads when a file is gone, so the saved page has to be dropped first.
    if (answer.status !== 200 || isHtml(answer)) await download.stored.catch(ignore);
    return answer.clone();
  } catch {
    return new Response('', { status: 504, statusText: 'Gateway Timeout' });
  }
}

async function staleWhileRevalidate(request: Request): Promise<Response> {
  const cache = await caches.open(RUNTIME_CACHE);
  const cached = await cache.match(request);

  const fetchPromise = fetch(request)
    .then((response) => {
      if (response && response.status === 200 && !isHtml(response)) {
        cache.put(request, response.clone());
      }
      return response;
    })
    .catch((): undefined => undefined);

  if (cached) {
    return cached;
  }

  const networkResponse = await fetchPromise;
  if (networkResponse) {
    return networkResponse;
  }

  return new Response('', { status: 504, statusText: 'Gateway Timeout' });
}
