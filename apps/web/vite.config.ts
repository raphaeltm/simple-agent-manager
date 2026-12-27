import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin, transformWithEsbuild } from 'vite';

/** How long a page open waits for the server before the service worker shows the saved copy. */
const DEFAULT_SW_NAVIGATION_TIMEOUT_MS = 400;
/** How long the saved copy may stand in for a slow server after the server last confirmed it. */
const DEFAULT_SW_SAVED_PAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** `setTimeout` fires at once for anything longer. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function readMs(raw: string | undefined, fallback: number): number {
  const configured = Number.parseInt(raw ?? '', 10);
  return configured >= 0 ? configured : fallback;
}

/**
 * Vite plugin that compiles src/sw.ts → dist/sw.js during build.
 * Uses Vite's built-in esbuild transform — no extra dependencies needed.
 *
 * It also writes the list of every file in this release, each with the files it cannot run
 * without, and names that list in index.html. The worker uses it to get a new release's files on
 * the device before switching to it, and to delete the files of releases nothing uses any more.
 *
 * Only runs during `vite build` (apply: 'build'). In dev mode, the service
 * worker is not served — pwa.ts registration will silently fail, which is
 * intentional since SW caching interferes with HMR during development.
 */
function buildServiceWorker(): Plugin {
  let navigationTimeoutMs = DEFAULT_SW_NAVIGATION_TIMEOUT_MS;
  let savedPageMaxAgeMs = DEFAULT_SW_SAVED_PAGE_MAX_AGE_MS;
  return {
    name: 'build-service-worker',
    apply: 'build',
    configResolved(config) {
      navigationTimeoutMs = Math.min(
        readMs(config.env.VITE_SW_NAVIGATION_TIMEOUT_MS, DEFAULT_SW_NAVIGATION_TIMEOUT_MS),
        MAX_TIMER_MS
      );
      savedPageMaxAgeMs = readMs(
        config.env.VITE_SW_SAVED_PAGE_MAX_AGE_MS,
        DEFAULT_SW_SAVED_PAGE_MAX_AGE_MS
      );
    },
    async writeBundle(options, bundle) {
      const outDir = options.dir ?? path.resolve(__dirname, 'dist');

      const htmlPath = path.resolve(outDir, 'index.html');
      const html = readFileSync(htmlPath, 'utf-8');
      const files = Object.values(bundle)
        .filter(({ fileName }) => fileName.startsWith('assets/') && !fileName.endsWith('.map'))
        .map((file): [string, string[]] => {
          const needs =
            file.type === 'chunk'
              ? [...file.imports, ...(file.viteMetadata?.importedCss ?? [])]
              : [];
          // Files index.html names itself are always fetched, so they are not repeated here.
          return [
            `/${file.fileName}`,
            needs.map((need) => `/${need}`).filter((need) => !html.includes(need)),
          ];
        })
        .sort(([a], [b]) => a.localeCompare(b, 'en'));
      if (!html.includes('</head>'))
        throw new Error('index.html has no </head> to name the files in');
      const list = JSON.stringify(Object.fromEntries(files));
      const listFile = `assets/release-files-${createHash('sha256').update(list).digest('hex').slice(0, 8)}.json`;
      writeFileSync(path.resolve(outDir, listFile), list);
      writeFileSync(
        htmlPath,
        html.replace(
          '</head>',
          `  <meta name="sam-release-files" content="/${listFile}">\n  </head>`
        )
      );

      const source = readFileSync(path.resolve(__dirname, 'src/sw.ts'), 'utf-8');
      const result = await transformWithEsbuild(source, 'sw.ts', {
        minify: true,
        target: 'es2020',
        define: {
          __SW_NAVIGATION_TIMEOUT_MS__: String(navigationTimeoutMs),
          __SW_SAVED_PAGE_MAX_AGE_MS__: String(savedPageMaxAgeMs),
        },
      });
      writeFileSync(path.resolve(outDir, 'sw.js'), result.code);
    },
  };
}

/**
 * Explicit vendor chunk groups.
 *
 * NOTE: this project builds with Rolldown (vite 8 / rolldown 1.x), so the option is
 * `output.advancedChunks.groups`; the legacy Rollup `output.manualChunks` is deprecated
 * on this bundler.
 *
 * ## Why this list is short
 *
 * What actually keeps the heavy libraries out of the initial load is route-level
 * `React.lazy` in `src/App.tsx` plus the dynamic `import('mermaid')` in
 * `src/components/MarkdownRenderer.tsx` — Rolldown emits a separate, non-preloaded
 * chunk for anything reachable only through a dynamic import.
 *
 * Adding a manual group for such a library is actively harmful: a group collapses all
 * matching modules into ONE chunk regardless of which dynamic boundary they sat behind,
 * so the chunk gets attached to the entry's *static* graph and ends up in
 * `index.html`'s `modulepreload` set. Keep route-only libraries out of eager groups.
 *
 * The same trap applies to *route* groups. Co-locating the `Project` shell with
 * `project-chat` to collapse their load waterfall — which is what this task originally
 * planned — produced one eager 1,199 kB / 343 kB gzip `route-project-chat` chunk, i.e.
 * the entire chat page downloaded on the login screen. That waterfall is instead
 * collapsed by starting both dynamic imports in parallel; see `src/App.tsx`.
 *
 * So `mermaid`, `recharts`, `@xyflow/react`, `react-markdown`, `remark-gfm` and
 * `prism-react-renderer` are deliberately NOT grouped — the bundler already isolates
 * them behind their routes, and grouping measurably regressed the initial load.
 * `apps/web/tests/playwright/lazy-route-chunks-audit.spec.ts` asserts none of them is
 * fetched on first paint, so a future group that reintroduces this fails CI.
 *
 * Only the top-level packages are matched; transitive dependencies are left to the
 * bundler because several (the `d3-*` family in particular) are shared between
 * `recharts` and `@xyflow/react`, and pinning a shared module into one group would drag
 * that whole group into the other route's load.
 *
 * - `vendor-react` — reachable from the entry and therefore eager by design. Splitting
 *   it out means a deploy that changes only app code does not invalidate it.
 */
const VENDOR_CHUNK_GROUPS = [
  { name: 'vendor-react', packages: ['react', 'react-dom', 'react-router', 'scheduler'] },
] as const;

/**
 * Matches `node_modules/<pkg>/` (including pnpm's nested `.pnpm/<id>/node_modules/`
 * layout) for any of `packages`.
 *
 * Anchoring on the separator stops `react` from also matching
 * `node_modules/react-markdown/`, and the trailing separator prevents matching packages merely prefixed with the name.
 */
function nodeModulesGroupTest(packages: readonly string[]): RegExp {
  const alternatives = packages.map((pkg) => pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`[\\\\/]node_modules[\\\\/](?:${alternatives})[\\\\/]`);
}

export default defineConfig({
  plugins: [tailwindcss(), react(), buildServiceWorker()],
  build: {
    outDir: 'dist',
    sourcemap: true,
    rollupOptions: {
      output: {
        advancedChunks: {
          groups: VENDOR_CHUNK_GROUPS.map((group, index) => ({
            name: group.name,
            test: nodeModulesGroupTest(group.packages),
            // Earlier entries win, so the specific libraries are claimed before the
            // broad `vendor-react` group can absorb anything.
            priority: VENDOR_CHUNK_GROUPS.length - index,
          })),
        },
      },
    },
  },
  server: {
    port: 5173,
    host: true,
    allowedHosts: true,
  },
});
