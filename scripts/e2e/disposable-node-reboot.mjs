#!/usr/bin/env node
/** Staging-only caller. Authentication values stay in memory and never enter output/files. */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import installations from '../deploy/staging-services.json' with { type: 'json' };

const DEFAULT_REQUEST_MS = 30_000;
const DEFAULT_POLL_MS = 10_000;
class CallerError extends Error {}

export async function run(argv, deps = {}) {
  const fetcher = deps.fetch ?? fetch;
  const env = deps.env ?? process.env;
  const out = deps.out ?? console.log;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const read = deps.read ?? readFile;
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      plan: { type: 'string' },
      account: { type: 'string' },
      'kv-namespace': { type: 'string' },
      target: { type: 'string' },
      'request-ms': { type: 'string' },
      'poll-ms': { type: 'string' },
    },
  });
  const [command, installation] = positionals;
  if (
    positionals.length !== 2 ||
    !['authorize', 'run', 'status'].includes(command) ||
    !['staging', 'staging2'].includes(installation) ||
    !values.plan
  )
    throw new CallerError(
      'Usage: disposable-node-reboot.mjs authorize|run|status staging|staging2 --plan <file> [--account <CF account> --kv-namespace <KV id>] [--target <staging sign-in target>]'
    );
  const plan = JSON.parse(await read(values.plan, 'utf8'));
  for (const key of [
    'nodeId',
    'workspaceId',
    'userId',
    'incarnation',
    'instanceId',
    'providerScope',
    'location',
    'installationId',
    'environment',
  ])
    if (typeof plan[key] !== 'string' || !plan[key]) throw new CallerError(`Plan requires ${key}`);
  if (
    plan.disposable !== true ||
    !/^[0-9]{1,20}$/.test(plan.instanceId) ||
    !Number.isInteger(plan.expiresAt) ||
    !Number.isInteger(plan.deadlineSeconds) ||
    plan.deadlineSeconds < 30 ||
    plan.deadlineSeconds > 900
  )
    throw new CallerError(
      'Plan must explicitly authorize one disposable instance and a 30–900 second deadline'
    );
  const requestMs = positive(values['request-ms'], DEFAULT_REQUEST_MS);
  const pollMs = positive(values['poll-ms'], DEFAULT_POLL_MS);
  const send = async (url, init) =>
    fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(requestMs) });
  if (command === 'authorize') {
    if (!values.account || !values['kv-namespace'] || !env.CF_TOKEN || plan.expiresAt <= now())
      throw new CallerError(
        'authorize needs CF_TOKEN, --account, --kv-namespace and an unexpired plan'
      );
    for (const id of [values.account, values['kv-namespace']])
      if (!/^[a-f0-9]{32}$/.test(id))
        throw new CallerError('Cloudflare account and KV namespace must be exact 32-character IDs');
    const url = `https://api.cloudflare.com/client/v4/accounts/${values.account}/storage/kv/namespaces/${values['kv-namespace']}/values/disposable-node-reboot-test:${encodeURIComponent(plan.nodeId)}`;
    const response = await send(url, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${env.CF_TOKEN}` },
      body: JSON.stringify(plan),
    });
    if (!response.ok)
      throw new CallerError(`Authorization write refused (HTTP ${response.status}); no reset sent`);
    out(
      JSON.stringify({
        nodeId: plan.nodeId,
        instanceId: plan.instanceId,
        authorization: 'written',
        expiresAt: plan.expiresAt,
      })
    );
    return 0;
  }
  const config = installations.installations[installation];
  const api = `https://api.${config.baseDomain}`;
  const target = values.target ?? config.smokeAuth?.target;
  if (!env.SAM_OIDC_TOKEN || !target)
    throw new CallerError(
      'Use exec_with_secrets oidc for audience = the staging API workload-identity-login URL and provide --target'
    );
  const login = await send(`${api}/api/auth/workload-identity-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: env.SAM_OIDC_TOKEN, target }),
  });
  if (!login.ok) throw new CallerError(`Staging sign-in refused (HTTP ${login.status})`);
  const auth = await login.json();
  if (typeof auth.sessionCookie !== 'string' || !auth.sessionCookie)
    throw new CallerError('Staging sign-in returned no session cookie');
  const headers = { 'Content-Type': 'application/json', Cookie: auth.sessionCookie };
  const path = `${api}/api/nodes/${encodeURIComponent(plan.nodeId)}/disposable-reboot-test`;
  const inspect = async () => {
    let response;
    try {
      response = await send(path, { headers });
    } catch {
      return {
        nodeId: plan.nodeId,
        recovery: 'unproven',
        diagnostic: 'inspection_transport_unavailable',
      };
    }
    if (response.status >= 500)
      return {
        nodeId: plan.nodeId,
        recovery: 'unproven',
        diagnostic: 'inspection_temporarily_unavailable',
      };
    if (!response.ok)
      throw new CallerError(
        `Reboot inspection refused (HTTP ${response.status}); inspect this exact node without resending`
      );
    return response.json();
  };
  if (command === 'status') {
    const result = await inspect();
    out(JSON.stringify(result));
    return result.recovery === 'recovered' ? 0 : 1;
  }
  // Deliberately ONE POST. If it times out, the caller must use status, never run again.
  const response = await send(path, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      confirmInstanceId: plan.instanceId,
      confirmIncarnation: plan.incarnation,
      disposable: true,
    }),
  });
  if (response.status !== 202)
    throw new CallerError(
      `Reboot test refused (HTTP ${response.status}); no alternate VM will be tried`
    );
  const started = await response.json();
  out(JSON.stringify(started));
  if (started.dispatch !== 'accepted') return 1;
  const deadline = Math.min(Date.parse(started.deadlineAt), now() + plan.deadlineSeconds * 1000);
  while (now() < deadline) {
    const result = await inspect();
    out(JSON.stringify(result));
    if (result.recovery === 'recovered' && now() < deadline) return 0;
    if (result.recovery === 'timed_out' || result.provider?.state === 'failed') return 1;
    await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
  }
  out(
    JSON.stringify({
      nodeId: plan.nodeId,
      recovery: 'timed_out',
      message: 'Provider acceptance is not SAM recovery. Inspect without resending.',
    })
  );
  return 1;
}

function positive(raw, fallback) {
  const result = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(result) || result <= 0)
    throw new CallerError('Timing options must be positive integers');
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      // Transport errors may contain credential-bearing headers. Emit a fixed diagnostic only.
      console.error(
        error instanceof CallerError
          ? error.message
          : 'Disposable reboot caller failed. Check staging authorization and exact plan; use status to inspect a possible send, never retry or choose another VM.'
      );
      process.exitCode = 1;
    });
}
