// Page rendering and small credential helpers for the owner-account service.
// The brand shell and its CSP script hashes come from scripts/build-scene.mjs.
import { maintenanceBrand } from '../maintenance-brand.generated';
import { maintenanceClientScript } from './client-script';
import type { ServiceEnv } from './types';

export const COOKIE = '__Host-sam-maintenance';
const headers: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'strict-origin',
  'X-Content-Type-Options': 'nosniff',
};
const pageBefore = maintenanceBrand.before;
const pageAfter = '<script>' + maintenanceClientScript + '</script>' + maintenanceBrand.after;
// The owner dashboard lays out its own glass panes, so it drops the shell's single card.
const CARD_OPEN = '<div class="setup-card sam-glass sam-glass-rim"><div class="setup-content">';
const CARD_CLOSE = '</div></div></main>';
const BODY = '<body class="maintenance-page sam-form">';
if (
  !pageBefore.endsWith(CARD_OPEN) ||
  !pageBefore.includes(BODY) ||
  !pageAfter.includes(CARD_CLOSE)
)
  throw new Error('Maintenance shell card markers missing');
const dashboardBefore = pageBefore
  .slice(0, -CARD_OPEN.length)
  .replace(BODY, '<body class="maintenance-page svc-page sam-form">');
const dashboardAfter = pageAfter.replace(CARD_CLOSE, '</main>');

export async function hash(value: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))]
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('');
}
export function random(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))]
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('');
}
/** Constant-time comparison of two strings; anything else is unequal. */
export function equal(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let n = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    n |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return n === 0;
}
const entities: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export function escape(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => entities[c] ?? c);
}
function pageHeaders(cookie?: string): Record<string, string> {
  const h = { ...headers };
  if (cookie) h['Set-Cookie'] = cookie;
  h['Content-Security-Policy'] += '; script-src ' + maintenanceBrand.scriptHashes;
  return h;
}
/** The owner dashboard: content that brings its own panes (owner-page.ts). */
export function dashboardPage(content: string): Response {
  return new Response(dashboardBefore + content + dashboardAfter, { headers: pageHeaders() });
}
/** A section of the dashboard, fetched by the page's script and inserted as it is. */
export function fragment(content: string, status = 200): Response {
  return new Response(content, { status, headers: pageHeaders() });
}
export function page(content: string, status = 200, cookie?: string): Response {
  const h = pageHeaders(cookie);
  content = content
    .replace(/class="badge"/g, 'class="hero-badge sam-glass sam-glass--chrome sam-glass-rim"')
    .replace(/<button(?![^>]*class=)/g, '<button class="sam-btn sam-btn--primary"')
    .replace(/class="secondary"/g, 'class="sam-btn sam-btn--secondary"')
    .replace(/class="primary-link"/g, 'class="sam-btn sam-btn--primary"')
    .replace(/class="quiet"/g, 'class="sam-link-quiet"');
  return new Response(pageBefore + content + pageAfter, { status, headers: h });
}
export function cookie(value: string, age: number): string {
  return COOKIE + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + String(age);
}
export function positive(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= max ? n : fallback;
}
export function sessionTtl(env: ServiceEnv): number {
  const value = Number(env.OWNER_SESSION_TTL_SECONDS || 86400);
  return Number.isInteger(value) && value >= 60 && value <= 2592000 ? value : 86400;
}
export function recoveryForm(message = ''): string {
  return (
    '<span class="badge">Your account. Your service.</span><h1>Open your installation service</h1><p>' +
    escape(
      message ||
        'Use the recovery credential saved when you claimed this service. Your Cloudflare deployment credentials are never used to sign in here.'
    ) +
    '</p><form method="post" action="/recover"><label for="recovery">Recovery credential</label><input id="recovery" name="recovery" type="password" autocomplete="off" required maxlength="128"><button>Sign in</button></form>'
  );
}
export function configuredNext(text: string): string {
  return (
    '<p>' +
    text +
    '</p><p><a class="primary-link" href="/">Continue to installation controls →</a></p>'
  );
}
export function bootstrapNext(origin: string | undefined): string {
  return (
    '<h2>What happens next</h2><p>Installing SAM from this service is not available yet.' +
    (origin
      ? ' To run SAM today, follow the <a href="' +
        escape(origin) +
        '/self-host.html">self-hosting guide</a>.'
      : '') +
    '</p>'
  );
}
export function accessRecovery(): string {
  return '<details class="access-details"><summary>Access &amp; recovery</summary><p>Replacing your recovery credential or signing out ends your current session.</p><form method="post" action="/rotate"><button class="secondary">Replace recovery credential</button></form><form method="post" action="/logout"><button class="secondary">Sign out</button></form></details>';
}
/** Access & recovery as a pane of the dashboard's Settings section. */
export function accessPane(): string {
  return '<section class="svc-pane sam-glass sam-glass-rim access-recovery"><div class="svc-pane-head"><h2>Access &amp; recovery</h2></div><p>Replacing your recovery credential or signing out ends your current session.</p><div class="svc-actions"><form method="post" action="/rotate"><button class="svc-btn sam-raised">Replace recovery credential</button></form><form method="post" action="/logout"><button class="svc-btn sam-raised">Sign out</button></form></div></section>';
}
export function ownerPage(recovery: string, next: string): string {
  return (
    '<span class="badge">Ownership verified</span>' +
    (recovery
      ? '<h1>Save your recovery credential</h1><p><strong>Ownership handoff verified.</strong> Save it in your password manager &mdash; it is the only way back in if you lose this browser session.</p><div class="recovery-row"><span id="owner-recovery-value"><code>' +
        escape(recovery) +
        '</code></span><button type="button" class="secondary" data-copy="owner-recovery-value">Copy</button></div>'
      : '<h1>Your installation service</h1><p><strong>Ownership handoff verified.</strong> This Worker and its durable ownership record run in your Cloudflare account.</p>') +
    next +
    accessRecovery()
  );
}
/** A same-origin redirect back to the service's home page. */
export function seeHome(): Response {
  return new Response(null, { status: 303, headers: { Location: '/' } });
}
