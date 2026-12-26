import sitemap from '@astrojs/sitemap';
import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';

import { expressiveCode } from './src/lib/expressive-code';

export default defineConfig({
  // Astro 7 defaults to 'jsx', which drops the newline between an inline element and the
  // next word in templates ("<code>x</code>⏎but" renders "xbut"). Keep HTML-aware compression.
  compressHTML: true,
  // Astro 7 defaults to 'attribute' ([data-astro-cid-x], specificity 0,1,0). Site CSS was written
  // for the zero-specificity :where(.astro-x) selectors, so e.g. `.post-body th` would override
  // `placement-explorer .compare th` and leave dark-on-dark table headers.
  scopedStyleStrategy: 'where',
  site: process.env.SITE_URL || 'https://www.simple-agent-manager.org',
  server: {
    allowedHosts: true,
  },
  integrations: [
    starlight({
      title: 'SAM Docs',
      description:
        'Documentation for Simple Agent Manager — ephemeral AI coding environments on Cloudflare Workers + multi-cloud VMs.',
      logo: {
        src: './src/assets/logo.png',
        replacesTitle: false,
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/raphaeltm/simple-agent-manager',
        },
      ],
      editLink: {
        baseUrl: 'https://github.com/raphaeltm/simple-agent-manager/edit/main/apps/www/',
      },
      sidebar: [
        {
          label: 'Getting Started',
          items: [
            { slug: 'docs/overview' },
            { slug: 'docs/quickstart' },
            { slug: 'docs/concepts' },
            { slug: 'docs/guides/recent-product-changes' },
          ],
        },
        {
          label: 'Guides',
          items: [
            { slug: 'docs/guides/agents' },
            { slug: 'docs/guides/idea-execution' },
            { slug: 'docs/guides/chat-features' },
            { slug: 'docs/guides/project-overview' },
            { slug: 'docs/guides/insights' },
            { slug: 'docs/guides/agent-context' },
            { slug: 'docs/guides/ideas' },
            { slug: 'docs/guides/collaboration' },
            { slug: 'docs/guides/account-map' },
            { slug: 'docs/guides/project-files' },
            { slug: 'docs/guides/library' },
            { slug: 'docs/guides/creating-workspaces' },
            { slug: 'docs/guides/compute-pools' },
            { slug: 'docs/guides/own-machines' },
            { slug: 'docs/guides/google-cloud' },
            { slug: 'docs/guides/session-resources' },
            { slug: 'docs/guides/instant-sessions' },
            { slug: 'docs/guides/session-troubleshooting' },
            { slug: 'docs/guides/reporting-issues' },
            { slug: 'docs/guides/inbox' },
            { slug: 'docs/guides/notifications' },
            { slug: 'docs/guides/scheduled-actions' },
            { slug: 'docs/guides/triggers' },
            { slug: 'docs/guides/webhook-triggers' },
            { slug: 'docs/guides/email-triggers' },
            { slug: 'docs/guides/workflows' },
            { slug: 'docs/guides/mcp-servers' },
            { slug: 'docs/guides/secret-execution' },
            { slug: 'docs/guides/workload-identity' },
            { slug: 'docs/guides/agent-sign-in' },
            { slug: 'docs/guides/two-factor-authentication' },
            { slug: 'docs/guides/ai-models-for-agents' },
            { slug: 'docs/guides/sam-assistant' },
            { slug: 'docs/guides/sam-connector' },
            { slug: 'docs/guides/cli' },
            { slug: 'docs/guides/app-deployments' },
            { slug: 'docs/guides/self-hosting' },
            { slug: 'docs/guides/installer' },
            { slug: 'docs/guides/admin-settings' },
            { slug: 'docs/guides/local-development' },
          ],
        },
        {
          label: 'Architecture',
          collapsed: true,
          items: [
            { slug: 'docs/architecture/overview' },
            { slug: 'docs/architecture/security' },
            { slug: 'docs/architecture/sam-account-assistant' },
          ],
        },
        {
          label: 'Reference',
          collapsed: true,
          items: [
            { slug: 'docs/reference/api' },
            { slug: 'docs/reference/vm-agent' },
            { slug: 'docs/reference/configuration' },
            { slug: 'docs/reference/cli-project-workflows' },
            { slug: 'docs/reference/cli-openapi' },
            { slug: 'docs/reference/contributing' },
            { slug: 'docs/reference/roadmap' },
          ],
        },
      ],
      // Code blocks (src/lib/expressive-code.ts). Plugins can be passed here instead of
      // `ec.config.mjs` because the site does not use the `<Code>` component.
      expressiveCode,
      customCss: ['./src/styles/starlight-custom.css'],
      head: [
        {
          tag: 'link',
          attrs: {
            rel: 'preload',
            href: '/fonts/Chillax-Variable.woff2',
            as: 'font',
            type: 'font/woff2',
            crossorigin: '',
          },
        },
        {
          tag: 'script',
          attrs: {
            src: '/scripts/tracker.js',
            'data-api': `https://api.${process.env.PUBLIC_BASE_DOMAIN || 'simple-agent-manager.org'}/api/t`,
            defer: true,
          },
        },
        {
          tag: 'script',
          attrs: { type: 'module', src: '/scripts/docs-mermaid.js' },
        },
      ],
      disable404Route: true,
    }),
    // The brand guide (/brand/) is published but not launched: keep it out of the sitemap.
    sitemap({ filter: (page) => !new URL(page).pathname.startsWith('/brand/') }),
  ],
  build: {
    assets: '_assets',
  },
});
