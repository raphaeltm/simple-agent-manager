// The owner's optional GitHub read token: lifts the service's GitHub reads (github-read.ts) off
// the anonymous limit that Cloudflare's shared egress addresses exhaust.
//
// Stored as this Worker's secret `GITHUB_READ_TOKEN`, written with the service's own deployment
// token (the same authority self-update uses), so it is never in Durable Object storage, never
// shown back, and kept by self-updates (script-upload.ts keeps secret bindings). Written and
// removed only by the owner route `/github-token` (coordinator.ts), behind the recovery-credential
// session and the same-origin check. Never logged: the logs say only that it changed.
//
// Narrowness: reading a public repository needs no permission at all, so the page asks for a
// fine-grained token limited to public repositories (read-only), or a classic token with no
// scopes. A classic token that carries any scope is refused (GitHub reports a classic token's
// scopes in `X-OAuth-Scopes`; a fine-grained token's permissions cannot be read back).
import { cloudflare, CloudflareError } from '../cloudflare';
import { SOURCE_SYNC_INSTANCE_NAME } from './builder-sync';
import { escape, page, seeHome } from './html';
import { maintenanceBuilder } from './jobs';
import { chip } from './section';
import type { ServiceContext } from './types';

export const GITHUB_TOKEN_SECRET = 'GITHUB_READ_TOKEN';
/** GitHub's classic and fine-grained personal access token formats. */
const TOKEN_SHAPE = /^(?:ghp_[A-Za-z0-9]{36,251}|github_pat_[A-Za-z0-9_]{22,251})$/;
const CHECK_TIMEOUT_MS = 10000;

type Checked = { ok: true } | { ok: false; reason: string };

/** Asks GitHub whether the token works and carries no classic scope. Never logs the token. */
export async function checkGithubToken(token: string): Promise<Checked> {
  if (!TOKEN_SHAPE.test(token))
    return { ok: false, reason: 'That is not a GitHub personal access token.' };
  let response: Response;
  try {
    // /rate_limit does not count against any limit and needs no permission.
    response = await fetch('https://api.github.com/rate_limit', {
      headers: {
        Authorization: 'Bearer ' + token,
        'User-Agent': 'SAM-owner-maintenance',
        Accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: 'GitHub could not be reached to check the token. Retry later.' };
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 401) return { ok: false, reason: 'GitHub did not accept this token.' };
  if (!response.ok)
    return {
      ok: false,
      reason: `GitHub could not check the token (HTTP ${response.status}). Retry later.`,
    };
  const scopes = response.headers.get('x-oauth-scopes');
  if (scopes !== null && scopes.trim() !== '')
    return {
      ok: false,
      reason:
        'This classic token has scopes. Reading SAM needs none: create a classic token with no scopes, or a fine-grained token for public repositories, read-only.',
    };
  return { ok: true };
}

/** The owner route: `action=set` with `token`, or `action=remove`. */
export async function saveGithubToken(
  service: ServiceContext,
  body: URLSearchParams
): Promise<Response> {
  const env = service.env;
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID || !env.INSTALLATION_ID)
    return refusal('This service is missing its Cloudflare access.', 409);
  const action = body.get('action');
  // Writing a secret deploys a new version of this Worker, which restarts its Durable Objects,
  // the builder's included: never while a deployment or a sync job is running.
  if ((action === 'set' || action === 'remove') && (await jobActive(service)))
    return refusal(
      'A deployment or a sync of the internal repo is running. Change the token once it has finished.',
      409
    );
  const target = {
    token: env.CF_API_TOKEN,
    accountId: env.CF_ACCOUNT_ID,
    script: env.INSTALLATION_ID,
  };
  try {
    if (action === 'remove') {
      await removeGithubTokenSecret(target);
      console.log('GitHub read token changed by the owner', { action: 'removed' });
      return seeHome();
    }
    if (action !== 'set') return refusal('Unknown action.', 400);
    const token = (body.get('token') ?? '').trim();
    const checked = await checkGithubToken(token);
    if (!checked.ok) return refusal(checked.reason, 400);
    await putGithubTokenSecret(target, token);
    console.log('GitHub read token changed by the owner', { action: 'set' });
    return seeHome();
  } catch (error) {
    const status = error instanceof CloudflareError ? error.status : 0;
    console.error('GitHub read token could not be saved', { action, status });
    return refusal(
      status
        ? `Cloudflare refused the change (HTTP ${status}).`
        : 'Cloudflare could not be reached.',
      502
    );
  }
}

const ACTIVE = ['starting', 'running'];
/** Whether the deployment builder or the sync job is active. Unreadable counts as active. */
async function jobActive(service: ServiceContext): Promise<boolean> {
  try {
    const [deploy, sync] = await Promise.all([
      maintenanceBuilder<{ status?: unknown }>(service, '/status'),
      maintenanceBuilder<{ status?: unknown }>(
        service,
        '/sync/status',
        undefined,
        SOURCE_SYNC_INSTANCE_NAME
      ),
    ]);
    return [deploy.status, sync.status].some(
      (status) => typeof status === 'string' && ACTIVE.includes(status)
    );
  } catch {
    return true;
  }
}

/** The Worker whose secret is written, and the Cloudflare token that may write it. */
export interface SecretTarget {
  token: string;
  accountId: string;
  script: string;
}
const secretsPath = (target: SecretTarget) =>
  `/accounts/${target.accountId}/workers/scripts/${target.script}/secrets`;

/** Writes the token as the service's secret. Cloudflare deploys a new version with it. */
export async function putGithubTokenSecret(target: SecretTarget, value: string): Promise<void> {
  await cloudflare(target.token, secretsPath(target), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: GITHUB_TOKEN_SECRET, text: value, type: 'secret_text' }),
  });
}

/** Removes the secret. Already absent counts as removed. */
export async function removeGithubTokenSecret(target: SecretTarget): Promise<void> {
  try {
    await cloudflare(target.token, `${secretsPath(target)}/${GITHUB_TOKEN_SECRET}`, {
      method: 'DELETE',
    });
  } catch (error) {
    if (!(error instanceof CloudflareError) || error.status !== 404) throw error;
  }
}

function refusal(reason: string, status: number): Response {
  return page(
    '<h1>GitHub read token not changed</h1><p>' +
      // Fixed sentences only; nothing from the request is echoed.
      escape(reason) +
      '</p><p><a href="/">Back to your installation service</a></p>',
    status
  );
}

/** The owner's GitHub read token control. Shows only whether a token is set. */
export function githubTokenSection(service: ServiceContext): string {
  const set = !!service.env.GITHUB_READ_TOKEN;
  return (
    '<section class="svc-pane sam-glass sam-glass-rim github-token"><div class="svc-pane-head"><h2>GitHub read token</h2>' +
    chip(set ? 'Set' : 'Not set', set ? 'ok' : 'neutral') +
    '</div>' +
    (set
      ? '<p><strong>Set.</strong> Update checks read GitHub with your token. It is stored as a secret of this service and is never shown again.</p><p class="muted">Changing it restarts this service; if the page does not load, reload it.</p><form method="post" action="/github-token"><input type="hidden" name="action" value="remove"><button class="svc-btn sam-raised">Remove the token</button></form>'
      : '<p><strong>Not set.</strong> Update checks read GitHub anonymously, and GitHub limits anonymous reads from Cloudflare. If a check says GitHub rate-limited it, add a token.</p><details><summary>Which token to create</summary><p>A fine-grained token with <em>Public repositories (read-only)</em> access, or a classic token with no scopes. The service refuses a classic token with scopes, but cannot see a fine-grained token&#39;s permissions: give it nothing beyond public read access. Saving it restarts this service; if the page does not load, reload it.</p></details><form method="post" action="/github-token"><input type="hidden" name="action" value="set"><label>Token <input class="sam-well" type="password" name="token" autocomplete="off" spellcheck="false" required maxlength="255"></label><button class="svc-btn sam-raised">Save token</button></form>') +
    '</section>'
  );
}
