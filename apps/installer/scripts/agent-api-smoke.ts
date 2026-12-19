// Live check of the installation service's agent API (src/service/agent-api.ts) with a REAL
// SAM workload identity token, against a throwaway bootstrap service on the staging account.
// Not part of CI (GitHub runners cannot get a SAM token). An agent runs it from a SAM chat:
//
//   exec_with_secrets {
//     secretNames: ["CF_TOKEN", "CF_ACCOUNT_ID"],
//     oidc: { audience: "https://<AGENT_SMOKE_NAME>.<workers.dev subdomain>.workers.dev" },
//     env: { AGENT_SMOKE_NAME: "sam-agent-smoke-<random>" },
//     command: "pnpm --filter @simple-agent-manager/installer exec tsx scripts/agent-api-smoke.ts"
//   }
//
// The token's own claims (issuer, project, user) become the trust setting, so it checks that
// SAM's real issuer, keys and claims verify in the service, then that the deploy queue reserves,
// reports and releases (agent-queue.ts; it needs no installation). The Worker is always deleted.
// Output names claim IDs and status codes only, never a token.
import * as v from 'valibot';

import { cloudflare } from '../src/cloudflare';
import { provision } from '../src/provision';
import { digest, randomSecret } from '../src/security';

const token = process.env.CF_TOKEN ?? process.env.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CF_ACCOUNT_ID ?? process.env.CLOUDFLARE_ACCOUNT_ID;
const oidc = process.env.SAM_OIDC_TOKEN;
const name = process.env.AGENT_SMOKE_NAME ?? '';
if (!token || !accountId || !oidc)
  throw new Error('Needs CF_TOKEN, CF_ACCOUNT_ID and SAM_OIDC_TOKEN');
if (!/^sam-agent-smoke-[a-z0-9]{6,20}$/.test(name))
  throw new Error('AGENT_SMOKE_NAME must be sam-agent-smoke-<random>');

// Only the token's own claims are read here (never logged); the service verifies the token.
const claims = v.parse(
  v.object({ iss: v.string(), aud: v.string(), project_id: v.string(), user_id: v.string() }),
  JSON.parse(Buffer.from(oidc.split('.')[1] ?? '', 'base64url').toString()) as unknown
);
const origin = 'https://install.example.invalid';
const key = randomSecret();
const results: string[] = [];
const expect = (label: string, ok: boolean, detail: string) => {
  results.push(`${ok ? 'PASS' : 'FAIL'} ${label}: ${detail}`);
  if (!ok) process.exitCode = 1;
};
let retried = 0;
try {
  const url = await provision(token, accountId, name, key, origin, Date.now() + 600000);
  if (!url) throw new Error('No workers.dev subdomain');
  if (url !== claims.aud) throw new Error(`Token audience does not match the service URL ${url}`);
  let ready = false;
  for (let attempt = 0; attempt < 30 && !ready; attempt++) {
    const health = await fetch(url + '/health').catch(() => null);
    ready = !!health?.ok && ((await health.json()) as { kind?: string }).kind === 'sam-maintenance';
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (!ready) throw new Error('Service did not come up');
  // While a new workers.dev route propagates, some requests get Cloudflare's own edge page
  // ("error code: 1042") instead of the Worker, and a new service has answered single non-JSON
  // 5xx pages. Those are retried and counted; the Worker's agent answers are always JSON.
  const call = async (path: string, bearer?: string, body: unknown = {}): Promise<Response> => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url + '/api/agent/' + path, {
        method: body === null ? 'GET' : 'POST',
        headers: {
          ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
          'Content-Type': 'application/json',
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      });
      const type = response.headers.get('Content-Type') ?? '';
      const edge =
        type.startsWith('text/plain') || (response.status >= 500 && !type.includes('json'));
      if (!edge || attempt >= 10) return response;
      retried++;
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  };
  const off = await call('push-token', oidc);
  expect('agent API absent before the owner trusts anyone', off.status === 404, String(off.status));
  const claim = await fetch(url + '/claim', {
    method: 'POST',
    headers: { Origin: origin },
    body: new URLSearchParams({ key, recovery: await digest(randomSecret()) }),
    redirect: 'manual',
  });
  const cookie = claim.headers.get('set-cookie')?.split(';')[0];
  if (claim.status !== 200 || !cookie) throw new Error('Owner claim failed: ' + claim.status);
  const save = (trust: unknown) =>
    fetch(url + '/agent-trust', {
      method: 'POST',
      headers: { Origin: url, Cookie: cookie },
      body: new URLSearchParams({ trust: JSON.stringify(trust) }),
      redirect: 'manual',
    });
  const otherProject = await save({
    issuer: claims.iss,
    allowedSources: [{ projectId: 'not-this-project' }],
  });
  expect('owner saves a trust setting', otherProject.status === 303, String(otherProject.status));
  const refused = await call('push-token', oidc);
  expect(
    'real token from an untrusted project refused',
    refused.status === 403,
    String(refused.status)
  );
  await save({
    issuer: claims.iss,
    allowedSources: [{ projectId: claims.project_id, userId: claims.user_id }],
  });
  const accepted = await call('push-token', oidc);
  const body = (await accepted.json()) as { error?: string };
  // A bootstrap service has no installation: verification passed when it says NOT_CONFIGURED.
  expect(
    'real token verified and trusted',
    accepted.status === 409 && body.error === 'NOT_CONFIGURED',
    `${accepted.status} ${body.error}`
  );
  // The deploy queue answers on a service with no installation: reserve, status, release.
  const QueueAnswer = v.object({
    error: v.optional(v.string()),
    mode: v.optional(v.string()),
    reservation: v.optional(v.string()),
    released: v.optional(v.string()),
    queue: v.optional(
      v.object({
        you: v.optional(
          v.object({
            position: v.optional(v.nullable(v.number())),
            mayDeploy: v.optional(v.boolean()),
          })
        ),
        queue: v.optional(v.array(v.unknown())),
      })
    ),
  });
  type QueueAnswer = v.InferOutput<typeof QueueAnswer>;
  // A non-JSON answer is reported by status and type, never parsed blindly.
  const answer = async (response: Response): Promise<QueueAnswer> => {
    const text = await response.text();
    try {
      return v.parse(QueueAnswer, JSON.parse(text) as unknown);
    } catch {
      return {
        error: `non-JSON ${response.status} ${response.headers.get('Content-Type')} ${text
          .replace(/<[^<>]{0,400}>/g, ' ')
          .replace(/\s+/g, ' ')
          .slice(0, 200)}`,
      };
    }
  };
  const reserve = await call('queue/reserve', oidc, { label: 'agent-api-smoke' });
  const reserved = await answer(reserve);
  expect(
    'queue reserve gives the first place and the turn',
    reserve.status === 200 &&
      reserved.reservation === 'reserved' &&
      reserved.mode === 'production' &&
      reserved.queue?.you?.position === 1 &&
      reserved.queue?.you?.mayDeploy === true,
    `${reserve.status} ${reserved.error ?? ''} ${reserved.reservation} ${reserved.mode} position ${reserved.queue?.you?.position}`
  );
  const status = await call('queue', oidc, null);
  const viewed = await answer(status);
  expect(
    'queue status shows the reservation',
    status.status === 200 && viewed.queue?.queue?.length === 1,
    `${status.status} ${viewed.error ?? ''} entries ${viewed.queue?.queue?.length}`
  );
  const release = await call('queue/release', oidc);
  const released = await answer(release);
  const after = await answer(await call('queue', oidc, null));
  expect(
    'queue release empties the queue',
    release.status === 200 && released.released === 'queue' && after.queue?.queue?.length === 0,
    `${release.status} ${released.error ?? ''} ${released.released} entries ${after.queue?.queue?.length}`
  );
  const [h, p, s] = oidc.split('.');
  const tampered = await call('push-token', `${h}.${p}.${(s ?? '').slice(0, -6)}AAAAAA`);
  expect('tampered signature refused', tampered.status === 401, String(tampered.status));
  const none = await call('push-token');
  expect('missing token refused', none.status === 401, String(none.status));
} finally {
  await cloudflare(token, `/accounts/${accountId}/workers/scripts/${name}?force=true`, {
    method: 'DELETE',
  });
  if (retried) results.push(`Retried ${retried} non-JSON edge answer(s) during propagation.`);
  results.push('Temporary service deleted.');
  console.log(results.join('\n'));
  if (process.exitCode) console.log('Agent API smoke FAILED');
}
