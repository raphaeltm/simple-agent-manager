// The owner coordinator: one Durable Object that persists ownership independently
// of the hosted bootstrap grant and claim lifetime. Every owner action passes its
// origin, size, form and session checks before reaching the job module.
import { AGENT_API_PREFIX, agentApi } from './agent-api';
import { clearQueue } from './agent-queue';
import { saveAgentTrust, TRUST_MAX_LENGTH } from './agent-trust';
import { bringAlarmForward } from './alarm-schedule';
import { saveGithubToken } from './github-token';
import {
  bootstrapNext,
  configuredNext,
  COOKIE,
  cookie,
  equal,
  escape,
  fragment,
  hash,
  ownerPage,
  page,
  positive,
  random,
  recoveryForm,
  seeHome,
  sessionTtl,
} from './html';
import { maintenanceAlarm } from './job-watch';
import { maintenanceJobAction } from './jobs';
import { ownerRead, SECTION_PATH, sectionName } from './owner-page';
import { saveUpdateChannel } from './release-channels';
import { ensureInternalRepoAlarm, ownerSync } from './repo-sync';
import { saveStagingMode } from './staging-mode';
import type { OwnerRecord, ServiceEnv, ServiceState } from './types';
import { SERVICE_BUNDLE_VERSION } from './version';

const ROUTES = [
  '/',
  '/claim',
  '/recover',
  '/rotate',
  '/confirm-rotate',
  '/logout',
  '/deploy',
  '/resume',
  '/cancel',
  '/setup',
  '/update-preview',
  '/update',
  '/sync',
  '/agent-trust',
  '/staging-mode',
  '/agent-queue-clear',
  '/github-token',
  '/update-channel',
];
const JOB_ROUTES = ['/deploy', '/resume', '/cancel', '/setup', '/update-preview', '/update'];
const FORM_LIMIT = 4096;
// The trust setting is up to 8192 characters of JSON, which URL encoding can triple.
const TRUST_FORM_LIMIT = TRUST_MAX_LENGTH * 4;

export class MaintenanceCoordinator {
  state: ServiceState;
  env: ServiceEnv;
  queue: Promise<unknown>;
  constructor(state: ServiceState, env: ServiceEnv) {
    this.state = state;
    this.env = env;
    this.queue = Promise.resolve();
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // Read-only owner views skip the queue: they write nothing (owner-page.ts), so they cannot
    // interleave with a queued read-modify-write, and a slow mutation cannot hold them up.
    if (request.method === 'GET' && isReadPath(url.pathname))
      return this.guard(this.read(request, url));
    const run = this.queue.then(() => this.handle(request));
    this.queue = run.catch(() => undefined);
    return this.guard(run);
  }
  async guard(run: Promise<Response>): Promise<Response> {
    try {
      return await run;
    } catch {
      return page(
        '<h1>Unable to complete this request</h1><p>Retry from this service. No credentials were logged.</p>',
        500
      );
    }
  }
  /** The coordinator alarm: job watch and internal repo routine (job-watch.ts). */
  async alarm(): Promise<void> {
    const run = this.queue.then(() => maintenanceAlarm(this));
    this.queue = run.catch(() => undefined);
    try {
      await run;
    } catch (error) {
      console.error('Coordinator alarm failed', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      // Never leave the schedule unarmed after a failed check, nor push back an earlier one.
      await bringAlarmForward(this.state.storage, Date.now() + 3600000);
    }
  }
  /** `GET /`, `GET /sections/<name>` and `GET /health`, outside the queue. */
  async read(request: Request, url: URL): Promise<Response> {
    if (url.pathname === '/health') return this.health();
    const refused = refuseRequest(request, url, this.env.INSTALLER_ORIGIN);
    if (refused) return refused;
    const owner = await this.state.storage.get<OwnerRecord>('owner');
    if (!owner)
      return page(
        '<h1>Not claimed</h1><p>Open this service using the installer handoff. Public recovery is unavailable until ownership is established.</p>',
        401
      );
    if (!(await hasOwnerSession(request, owner, Date.now())))
      return request.headers.get('X-SAM-Section') === '1'
        ? fragment('<p>Sign in again.</p>', 401)
        : page(recoveryForm(), 401);
    if (!this.env.INSTALLATION_CONFIG)
      return page(ownerPage('', bootstrapNext(this.env.INSTALLER_ORIGIN)));
    return ownerRead(this, request, url);
  }
  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url),
      path = url.pathname,
      now = Date.now();
    if (path === '/health' && request.method === 'GET') return this.health();
    // Bearer-token API for SAM agents (agent-api.ts). It never reads the owner cookie, and the
    // owner routes below never accept a bearer token.
    if (path.startsWith(AGENT_API_PREFIX)) return agentApi(this, request, url);
    const refused = refuseRequest(request, url, this.env.INSTALLER_ORIGIN);
    if (refused) return refused;
    // Only POST routes read the form; GET / never does.
    const body =
      request.method === 'POST'
        ? await readForm(request, path === '/agent-trust' ? TRUST_FORM_LIMIT : FORM_LIMIT)
        : new URLSearchParams();
    if (body instanceof Response) return body;
    const owner = await this.state.storage.get<OwnerRecord>('owner');
    if (path === '/claim') return this.claim(body, owner, now);
    if (!owner)
      return page(
        '<h1>Not claimed</h1><p>Open this service using the installer handoff. Public recovery is unavailable until ownership is established.</p>',
        401
      );
    if (path === '/recover') return this.recover(body, owner, now);
    if (!(await hasOwnerSession(request, owner, now))) return page(recoveryForm(), 401);
    // Only an owner's visit arms the daily sync; later alarms re-arm themselves.
    await ensureInternalRepoAlarm(this).catch(() => undefined);
    return this.ownerAction(path, body, owner, now, url.origin);
  }
  health(): Response {
    return Response.json(
      {
        ok: true,
        kind: 'sam-maintenance',
        deploymentConfigured: !!this.env.INSTALLATION_CONFIG,
        // The running bundle's content hash (version.ts); it changes when the service updates itself.
        version: SERVICE_BUNDLE_VERSION,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
  /** Routes reached only with a valid owner session. */
  async ownerAction(
    path: string,
    body: URLSearchParams,
    owner: OwnerRecord,
    now: number,
    origin: string
  ): Promise<Response> {
    if (JOB_ROUTES.includes(path)) return maintenanceJobAction(this, path, body);
    if (path === '/logout') {
      owner.sessionHash = '';
      owner.sessionExpires = 0;
      await this.state.storage.put('owner', owner);
      return page(recoveryForm('You have signed out.'), 200, cookie('', 0));
    }
    if (path === '/rotate') return this.rotate(owner, now);
    if (path === '/confirm-rotate') return this.confirmRotate(body, owner, now);
    if (path === '/sync') {
      if (!this.env.INSTALLATION_CONFIG) return page('<h1>Deployment is not configured</h1>', 409);
      await ownerSync(this);
      return seeHome();
    }
    if (path === '/agent-trust') return this.saveTrust(body, origin);
    if (path === '/staging-mode') {
      // The only writer of staging mode (staging-mode.ts); agent routes never reach here.
      const mode = body.get('mode');
      if (mode !== 'on' && mode !== 'off') return page('<h1>Unknown staging mode</h1>', 400);
      if (mode === 'on' && body.get('understood') !== 'yes')
        return page(
          '<h1>Staging mode not turned on</h1><p>Confirm that trusted agents may deploy their own code with this installation&#39;s Cloudflare credentials.</p><p><a href="/">Back to your installation service</a></p>',
          400
        );
      await saveStagingMode(this, mode === 'on');
      return seeHome();
    }
    if (path === '/update-channel') {
      // The only writer of the update channel (release-channels.ts); agent routes never reach here.
      if (!(await saveUpdateChannel(this, body.get('channel'))))
        return page(
          '<h1>Unknown update channel</h1><p>Your channel is unchanged.</p><p><a href="/">Back to your installation service</a></p>',
          400
        );
      return seeHome();
    }
    if (path === '/github-token') {
      if (!this.env.INSTALLATION_CONFIG) return page('<h1>Deployment is not configured</h1>', 409);
      return saveGithubToken(this, body);
    }
    if (path === '/agent-queue-clear') {
      // The owner's reset of the deploy queue (agent-queue.ts): no holder, nobody waiting.
      await clearQueue(this);
      return seeHome();
    }
    return page('<h1>Not found</h1>', 404);
  }
  /** The owner's trust setting for SAM agents; the only writer of it (agent-trust.ts). */
  async saveTrust(body: URLSearchParams, origin: string): Promise<Response> {
    // Allowed before an installation is configured: agent calls then answer NOT_CONFIGURED.
    const problems = await saveAgentTrust(this, body.get('trust') ?? '', origin);
    if (!problems.length) return seeHome();
    return page(
      '<h1>Trust setting not saved</h1><p>The previous setting is unchanged. Fix these problems and save again:</p><ul>' +
        problems.map((problem) => '<li>' + escape(problem) + '</li>').join('') +
        '</ul><p><a href="/">Back to your installation service</a></p>',
      400
    );
  }
  async claim(
    body: URLSearchParams,
    owner: OwnerRecord | undefined,
    now: number
  ): Promise<Response> {
    const key = body.get('key');
    if (owner)
      return page(
        '<h1>Already claimed</h1><p>Use your saved recovery credential to sign in at this service.</p>',
        409
      );
    if (
      !Number.isFinite(Number(this.env.CLAIM_EXPIRES)) ||
      now >= Number(this.env.CLAIM_EXPIRES) ||
      typeof key !== 'string' ||
      key.length > 128 ||
      !equal(await hash(key), this.env.OWNER_KEY_HASH)
    )
      return page(
        '<h1>This handoff has expired or is invalid</h1><p>Return to the installer. An unclaimed service cannot be administered publicly.</p>',
        403
      );
    const submittedRecovery = body.get('recovery');
    if (
      this.env.CLIENT_RECOVERY_REQUIRED === 'true' &&
      (typeof submittedRecovery !== 'string' || !/^[a-f0-9]{64}$/.test(submittedRecovery))
    )
      return page(
        '<h1>Save a recovery credential first</h1><p>Return to the handoff page and save its browser-generated recovery credential before claiming this service.</p>',
        400
      );
    if (
      submittedRecovery !== null &&
      (typeof submittedRecovery !== 'string' || !/^[a-f0-9]{64}$/.test(submittedRecovery))
    )
      return page('<h1>Invalid recovery credential</h1>', 400);
    const recovery = submittedRecovery || random(),
      session = random(),
      ttl = sessionTtl(this.env);
    const record: OwnerRecord = {
      recoveryHash: await hash(recovery),
      sessionHash: await hash(session),
      sessionExpires: now + ttl * 1000,
      claimedAt: now,
    };
    const claimed = await this.state.storage.transaction(async (storage) => {
      if (await storage.get('owner')) return false;
      await storage.put('owner', record);
      return true;
    });
    if (!claimed) return page('<h1>Already claimed</h1>', 409);
    return page(
      ownerPage(
        recovery,
        this.env.INSTALLATION_CONFIG
          ? configuredNext(
              'Your installation settings are ready. Continue to installation controls to approve the build.'
            )
          : bootstrapNext(this.env.INSTALLER_ORIGIN)
      ),
      200,
      cookie(session, ttl)
    );
  }
  async recover(body: URLSearchParams, owner: OwnerRecord, now: number): Promise<Response> {
    const windowSeconds = positive(this.env.OWNER_RECOVERY_WINDOW_SECONDS, 900, 86400),
      maxAttempts = positive(this.env.OWNER_RECOVERY_MAX_ATTEMPTS, 10, 100);
    let attempts = await this.state.storage.get<{ started: number; count: number }>(
      'recoveryAttempts'
    );
    if (!attempts || now - attempts.started >= windowSeconds * 1000)
      attempts = { started: now, count: 0 };
    if (attempts.count >= maxAttempts)
      return page(
        recoveryForm('Too many recovery attempts. Try again after the recovery rate-limit window.'),
        429
      );
    attempts.count++;
    await this.state.storage.put('recoveryAttempts', attempts);
    const credential = body.get('recovery');
    if (
      typeof credential !== 'string' ||
      credential.length > 128 ||
      !equal(await hash(credential), owner.recoveryHash)
    )
      return page(recoveryForm('The recovery credential is invalid.'), 401);
    const session = random(),
      ttl = sessionTtl(this.env);
    owner.sessionHash = await hash(session);
    owner.sessionExpires = now + ttl * 1000;
    await this.state.storage.put('owner', owner);
    await this.state.storage.delete('recoveryAttempts');
    return page(
      ownerPage(
        '',
        this.env.INSTALLATION_CONFIG
          ? configuredNext(
              'Your installation service is ready. Continue to installation controls to view progress.'
            )
          : bootstrapNext(this.env.INSTALLER_ORIGIN)
      ),
      200,
      cookie(session, ttl)
    );
  }
  async rotate(owner: OwnerRecord, now: number): Promise<Response> {
    const recovery = random(),
      rotation = random(),
      seconds = positive(this.env.OWNER_ROTATION_TTL_SECONDS, 900, 3600);
    owner.pendingRecovery = {
      hash: await hash(recovery),
      id: rotation,
      expires: now + seconds * 1000,
    };
    await this.state.storage.put('owner', owner);
    return page(
      '<h1>Save your new recovery credential</h1><p>Your current recovery credential remains valid until you confirm. Save the new value in your password manager first.</p><code>' +
        escape(recovery) +
        '</code><form method="post" action="/confirm-rotate"><input type="hidden" name="rotation" value="' +
        rotation +
        '"><label><input type="checkbox" name="saved" value="yes" required> I saved the new recovery credential.</label><button>Confirm replacement</button></form><p><a href="/">Keep my current credential</a></p>'
    );
  }
  async confirmRotate(body: URLSearchParams, owner: OwnerRecord, now: number): Promise<Response> {
    const pending = owner.pendingRecovery;
    if (
      !pending ||
      pending.expires <= now ||
      body.get('saved') !== 'yes' ||
      !equal(body.get('rotation'), pending.id)
    )
      return page(
        '<h1>Review the replacement again</h1><p>No recovery credential was changed. Return to maintenance to begin a new replacement.</p>',
        409
      );
    const session = random(),
      ttl = sessionTtl(this.env);
    owner.recoveryHash = pending.hash;
    delete owner.pendingRecovery;
    owner.sessionHash = await hash(session);
    owner.sessionExpires = now + ttl * 1000;
    await this.state.storage.put('owner', owner);
    await this.state.storage.delete('recoveryAttempts');
    return page(
      '<h1>Recovery credential replaced</h1><p>Your saved new credential is now active. The previous credential and previous browser sessions have been revoked.</p><p><a href="/">Back to your installation service →</a></p>',
      200,
      cookie(session, ttl)
    );
  }
}

/** The owner views and `/health`, served outside the request queue. */
function isReadPath(path: string): boolean {
  return path === '/' || path === '/health' || path.startsWith(SECTION_PATH);
}

/** The rejection page for an unknown route, method or cross-origin mutation, else null. */
function refuseRequest(
  request: Request,
  url: URL,
  installerOrigin: string | undefined
): Response | null {
  const path = url.pathname;
  const section = path.startsWith(SECTION_PATH);
  if (!ROUTES.includes(path) && !(section && sectionName(path.slice(SECTION_PATH.length))))
    return page('<h1>Not found</h1>', 404);
  if (request.method !== 'GET' && request.method !== 'POST')
    return page('<h1>Method not allowed</h1>', 405);
  if (request.method === 'POST') {
    const expected = path === '/claim' ? installerOrigin : url.origin;
    if (request.headers.get('Origin') !== expected) return page('<h1>Forbidden</h1>', 403);
  }
  if (path !== '/' && !section && request.method !== 'POST')
    return page('<h1>Method not allowed</h1>', 405);
  if (section && request.method !== 'GET') return page('<h1>Method not allowed</h1>', 405);
  return null;
}

/** True when the request carries this owner's current session cookie. */
async function hasOwnerSession(
  request: Request,
  owner: OwnerRecord,
  now: number
): Promise<boolean> {
  const token = request.headers
    .get('Cookie')
    ?.split(';')
    .map((x) => x.trim())
    .find((x) => x.startsWith(COOKIE + '='))
    ?.slice(COOKIE.length + 1);
  return (
    !!token &&
    token.length <= 128 &&
    now < owner.sessionExpires &&
    equal(await hash(token), owner.sessionHash)
  );
}

/** Reads a bounded urlencoded form, or returns the rejection page. */
async function readForm(request: Request, limit: number): Promise<URLSearchParams | Response> {
  if (Number(request.headers.get('Content-Length') || 0) > limit)
    return page('<h1>Request too large</h1>', 413);
  const reader = request.body?.getReader();
  let length = 0;
  const chunks: Uint8Array[] = [];
  if (reader) {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return page('<h1>Request too large</h1>', 413);
      }
      chunks.push(part.value);
    }
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (!(request.headers.get('Content-Type') || '').startsWith('application/x-www-form-urlencoded'))
    return page('<h1>Unsupported form</h1>', 415);
  return new URLSearchParams(new TextDecoder().decode(bytes));
}
