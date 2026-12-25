import { readFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What the host serves: path → body. `/` is the page every route answers with. */
export type Site = ReadonlyMap<string, string | Buffer>;

const CONTENT_TYPES: Record<string, string> = {
  js: 'application/javascript',
  mjs: 'application/javascript',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  png: 'image/png',
  webmanifest: 'application/manifest+json',
};

/** The parts of the build that do not change between the small releases below. */
const STATIC_FILES = [
  '/sw.js',
  '/offline.html',
  '/manifest.webmanifest',
  '/favicon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
];

const LAZY_PAGES = ['chat', 'inbox'];

/** `r1` → `/assets/chat-r1______.js`: every release renames every file, as a content hash does. */
export function assetPath(name: string, release: string): string {
  return `/assets/${name}-${release.padEnd(8, '_')}.js`;
}

/**
 * A two-page app split like the real one: an entry script and one script per route, loaded on
 * demand, with the reload that `lib/lazy-with-retry.ts` does once when a script is gone.
 *
 * `chatNeeds` moves part of the chat script into a file of that name, as a bundler does when two
 * routes start to share code: a file no earlier release had.
 */
export function makeRelease(release: string, chatNeeds?: string): Site {
  const shared = chatNeeds ? [assetPath(chatNeeds, release)] : [];
  const entryScript = assetPath('entry', release);
  const files = Object.fromEntries([
    ...['entry', ...LAZY_PAGES].map((name) => [
      assetPath(name, release),
      name === 'chat' ? shared : [],
    ]),
    ...shared.map((file) => [file, []]),
  ]) as Record<string, string[]>;
  const list = assetPath('release-files', release).replace('.js', '.json');
  const entry = `
    const route = location.pathname.slice(1);
    const show = (text) => { document.getElementById('root').textContent = text; };
    window.openRoute = async (name) => {
      try { show((await import('/assets/' + name + '-${release.padEnd(8, '_')}.js')).default); }
      catch {
        if (sessionStorage.getItem('reloaded')) { show('chunk error'); return; }
        sessionStorage.setItem('reloaded', '1');
        history.replaceState(null, '', '/' + name);
        location.reload();
      }
    };
    if (${JSON.stringify(LAZY_PAGES)}.includes(route)) window.openRoute(route);
    else show('home ${release}');
    addEventListener('load', () => navigator.serviceWorker.register('/sw.js'));`;
  return new Map<string, string | Buffer>([
    ...STATIC_FILES.map((file): [string, Buffer] => [file, readFileSync(`dist${file}`)]),
    [
      '/',
      `<!doctype html><html><head><link rel="icon" href="/favicon.png">
<script type="module" crossorigin src="${entryScript}"></script>
<meta name="sam-release-files" content="${list}"></head><body><div id="root"></div></body></html>`,
    ],
    [list, JSON.stringify(files)],
    [entryScript, entry],
    ...shared.map((file): [string, string] => [file, 'export {};']),
    ...LAZY_PAGES.map((name): [string, string] => [
      assetPath(name, release),
      `${name === 'chat' ? shared.map((file) => `import '${file}';`).join('') : ''}export default '${name} ${release}';`,
    ]),
  ]);
}

/**
 * Serves `site` the way Cloudflare Pages serves the app: `/index.html` redirects to `/`, and any
 * unknown path, including a script an earlier release had, answers index.html with status 200.
 */
export class PagesServer {
  site: Site;
  /** Refuse every connection. */
  offline = false;
  /** Accept page requests but do not answer them until `answerPages()`. */
  holdPages = false;
  /** Answer page requests with this status instead of 200. */
  pageStatus = 200;
  /** Fail requests for these exact paths. */
  readonly broken = new Set<string>();
  readonly requests: string[] = [];
  private held: ServerResponse[] = [];
  private readonly server: Server;

  constructor(site: Site) {
    this.site = site;
    this.server = createServer((request, response) => {
      const { pathname } = new URL(request.url ?? '/', 'http://localhost');
      if (this.offline || this.broken.has(pathname)) {
        request.socket.destroy();
        return;
      }
      this.requests.push(pathname);
      if (pathname === '/index.html') {
        response.writeHead(308, { Location: '/' }).end();
        return;
      }
      const file = pathname === '/' ? undefined : this.site.get(pathname);
      if (file !== undefined) {
        const type = CONTENT_TYPES[pathname.split('.').at(-1) ?? ''] ?? 'text/html; charset=utf-8';
        response
          .writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=0' })
          .end(file);
        return;
      }
      if (this.holdPages && !pathname.startsWith('/assets/')) this.held.push(response);
      else this.answerPage(response);
    });
  }

  private answerPage(response: ServerResponse): void {
    response
      .writeHead(this.pageStatus, { 'Content-Type': 'text/html; charset=utf-8' })
      .end(this.pageStatus === 200 ? this.site.get('/') : '<h1>Server error</h1>');
  }

  /** Answer the page requests that have been waiting, with what the site serves now. */
  answerPages(): void {
    this.holdPages = false;
    for (const response of this.held.splice(0)) this.answerPage(response);
  }

  get heldPages(): number {
    return this.held.length;
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
}
