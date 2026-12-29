// node --test scripts/deploy/staging-service.test.mjs (run in CI by
// scripts/quality/staging-service-tooling.test.ts).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';

import { SECONDARY_INSTALLATIONS } from './staging-installations.mjs';
import { parseCommand, run } from './staging-service-commands.mjs';
import { smoke, SMOKE_CONFIG } from './staging-service-smoke.mjs';
import { migrationTags } from './staging-migration-guard.mjs';
import {
  agentBranch,
  createOutput,
  EXIT,
  pushEnv,
  readConfig,
  readToken,
  resolveInstallation,
  UsageError,
} from './staging-service-lib.mjs';

const ORIGIN = 'https://sam-maintenance-test.example.workers.dev';
const NOW = Date.parse('2026-12-10T12:00:00Z');
const COMMIT = 'a'.repeat(40);
const JOB = 'b'.repeat(32);
const PUSH_TOKEN = 'artifacts-push-token-SECRET-0123456789';
const MAIN_TOML = readFileSync(new URL('../../apps/api/wrangler.toml', import.meta.url), 'utf8');
const NEXT_TAG = `v${Number(migrationTags(MAIN_TOML, 'main').at(-1).slice(1)) + 1}`;
const TOML_WITH_MIGRATION = `${MAIN_TOML}\n[[migrations]]\ntag = "${NEXT_TAG}"\nnew_sqlite_classes = ["NewThing"]\n`;

function jwt(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.c2lnbmF0dXJlLXNlY3JldC1wYXJ0`;
}
const TOKEN = jwt({ aud: ORIGIN, exp: NOW / 1000 + 300, iss: 'https://api.example/oidc' });

const installations = readConfig(
  JSON.stringify({
    installations: {
      staging: { serviceOrigin: ORIGIN, baseDomain: 'sammy.party' },
      staging2: { serviceOrigin: ORIGIN, baseDomain: 'sammy2.party' },
    },
  })
);

const view = (you, extra = {}) => ({
  now: new Date(NOW).toISOString(),
  graceMinutes: 10,
  free: false,
  holder: null,
  queue: [],
  you: { holds: false, mayDeploy: false, position: null, ...you },
  ...extra,
});

/**
 * A mocked installation service: answers the agent API routes from `routes`, checks the bearer
 * token, and records every call. A route is a function of the parsed body returning
 * [status, body], or a list of them answered in order.
 */
function service(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const path = new URL(url).pathname.replace('/api/agent/', '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({
      method: init.method,
      path,
      body,
      auth: init.headers.Authorization,
      redirect: init.redirect,
    });
    if (init.headers.Authorization !== `Bearer ${TOKEN}`)
      return Response.json({ error: 'UNAUTHORIZED', reason: 'malformed' }, { status: 401 });
    const key = `${init.method} ${path}`;
    let route = routes[key];
    // A list of answers (each [status, body]) is answered in order, the last one repeating.
    if (Array.isArray(route) && Array.isArray(route[0]))
      route = route.length > 1 ? route.shift() : route[0];
    if (!route) return Response.json({ error: 'NOT_FOUND' }, { status: 404 });
    const [status, answer] = typeof route === 'function' ? route(body) : route;
    return Response.json({ mode: 'staging', ...answer }, { status });
  };
  return { fetch, calls };
}

function harness({
  routes = {},
  env = {},
  git = {},
  now = () => NOW,
  sleep = async () => {},
} = {}) {
  const { fetch, calls } = service(routes);
  const printed = [];
  const out = createOutput({ out: (s) => printed.push(s), err: (s) => printed.push(s) });
  const gitCalls = [];
  const fakeGit = {
    revParse: (ref) => (gitCalls.push(['revParse', ref]), ref === 'HEAD' ? COMMIT : ref),
    currentBranch: () => 'sam/my-change',
    fetchMain: () => gitCalls.push(['fetchMain']),
    show: (ref) => (gitCalls.push(['show', ref]), MAIN_TOML),
    push: (remote, refspec, pushEnvironment) => {
      gitCalls.push(['push', remote, refspec, pushEnvironment]);
      return { status: 0, output: `To ${remote}\n*\t${refspec}\t[new branch]\n` };
    },
    ...git,
  };
  const deps = {
    env: { SAM_OIDC_TOKEN: TOKEN, SAM_TASK_ID: 'task-123', ...env },
    fetch,
    out,
    now,
    sleep,
    installations,
    git: fakeGit,
    smoke: async () => EXIT.OK,
  };
  return {
    calls,
    gitCalls,
    printed,
    text: () => printed.join(''),
    run: (...argv) => run(argv, deps),
  };
}

const myTurn = { 'GET queue': [200, { queue: view({ mayDeploy: true }) }] };
const pushToken = {
  'POST push-token': [
    200,
    {
      remote: 'https://artifacts.example/repo.git',
      token: PUSH_TOKEN,
      expiresAt: 'x',
      branchPrefix: 'agent/',
    },
  ],
};

test('argument handling', () => {
  assert.deepEqual(parseCommand(['status', 'staging']).command, 'status');
  const deploy = parseCommand(['deploy', 'staging2', '--commit', 'HEAD', '--hold', '45', '--wait']);
  assert.equal(deploy.options.hold, 45);
  assert.equal(deploy.options.wait, true);
  assert.equal(parseCommand(['job', 'staging', JOB]).jobId, JOB);
  assert.deepEqual(parseCommand(['smoke', 'staging', '--', 'health.spec.ts']).passThrough, [
    'health.spec.ts',
  ]);
  assert.equal(parseCommand(['--help']).command, 'help');
  for (const argv of [
    [],
    ['deploy'],
    ['launch', 'staging'],
    ['status', 'staging', 'extra'],
    ['job', 'staging'],
    ['job', 'staging', 'not-a-job'],
    ['status', 'staging', '--wait'],
    ['reserve', 'staging', '--commit', COMMIT],
    ['deploy', 'staging', '--hold', '0'],
    ['deploy', 'staging', '--hold', '1.5'],
    ['deploy', 'staging', '--hold', '99999'],
    ['deploy', 'staging', '--unknown'],
    ['status', 'staging', '--', 'x'],
  ])
    assert.throws(() => parseCommand(argv), UsageError, argv.join(' '));
});

test('installation config: registered services resolve independently; legacy targets match their allowlist', () => {
  const checkedIn = readConfig();
  assert.ok(Object.hasOwn(checkedIn, 'staging'));
  for (const [name, entry] of Object.entries(SECONDARY_INSTALLATIONS)) {
    assert.equal(checkedIn[name].baseDomain, entry.baseDomain);
  }
  assert.throws(() => resolveInstallation(checkedIn, 'production'), /Unknown installation/);
  // Every ready installation has its own origin; adding another needs no test allowlist edit.
  const resolved = Object.keys(checkedIn).map((name) => resolveInstallation(checkedIn, name, {}));
  for (const target of resolved) assert.match(target.origin, /^https:\/\/[a-z0-9.-]+$/);
  assert.equal(new Set(resolved.map((target) => target.origin)).size, resolved.length);
  assert.equal(resolveInstallation(installations, 'staging').origin, ORIGIN);
  assert.equal(
    resolveInstallation(installations, 'staging', {
      STAGING_SERVICE_ORIGIN: 'https://other.example',
    }).origin,
    'https://other.example'
  );
  for (const bad of ['http://x.example', 'https://u:p@x.example', 'https://x.example/path', 'nope'])
    assert.throws(
      () => resolveInstallation(installations, 'staging', { STAGING_SERVICE_ORIGIN: bad }),
      UsageError,
      bad
    );
});

test('a third service resolves without a legacy GitHub deployment registration', () => {
  const registered = readConfig(
    JSON.stringify({
      installations: {
        ...installations,
        staging3: {
          serviceOrigin: 'https://third-maintenance.example.workers.dev',
          baseDomain: 'third-staging.example',
        },
      },
    })
  );
  assert.deepEqual(resolveInstallation(registered, 'staging3'), {
    name: 'staging3',
    origin: 'https://third-maintenance.example.workers.dev',
    baseDomain: 'third-staging.example',
    overridden: false,
  });
  assert.throws(() => resolveInstallation(registered, 'production'), /Unknown installation/);
  assert.throws(() => resolveInstallation(registered, 'staging4'), /Unknown installation/);
});

test('token: required, audience must be the service, not expired', () => {
  assert.equal(readToken({ SAM_OIDC_TOKEN: TOKEN }, ORIGIN, NOW).expiresAt, NOW + 300000);
  assert.throws(() => readToken({}, ORIGIN, NOW), /exec_with_secrets/);
  assert.throws(() => readToken({ SAM_OIDC_TOKEN: 'abc' }, ORIGIN, NOW), /not a JWT/);
  assert.throws(
    () =>
      readToken(
        { SAM_OIDC_TOKEN: jwt({ aud: 'https://other.example', exp: NOW / 1000 + 60 }) },
        ORIGIN,
        NOW
      ),
    /audience/
  );
  assert.throws(
    () => readToken({ SAM_OIDC_TOKEN: jwt({ aud: ORIGIN, exp: NOW / 1000 - 1 }) }, ORIGIN, NOW),
    /expired/
  );
});

test('status, reserve and release show the queue; reserve sends branch label and task', async () => {
  const h = harness({
    routes: {
      'GET queue': [
        200,
        {
          queue: view(
            {
              position: 2,
              turnStarts: '2026-12-10T12:30:00.000Z',
              turnEnds: '2026-12-10T12:40:00.000Z',
            },
            {
              holder: { label: 'other', expiresAt: '2026-12-10T12:30:00.000Z' },
              queue: [
                { position: 1, label: 'first', status: 'waiting', turnStarts: 'a', turnEnds: 'b' },
              ],
            }
          ),
        },
      ],
      'POST queue/reserve': [
        200,
        { reservation: 'reserved', queue: view({ position: 2, turnStarts: 't1', turnEnds: 't2' }) },
      ],
      'POST queue/release': [200, { released: 'queue', queue: view({}) }],
    },
  });
  assert.equal(await h.run('status', 'staging'), EXIT.OK);
  assert.match(h.text(), /Holder: other, until 2026-12-10T12:30/);
  assert.match(h.text(), /You: number 2, turn starts 2026-12-10T12:30:00.000Z/);
  assert.equal(await h.run('reserve', 'staging'), EXIT.OK);
  assert.deepEqual(h.calls.at(-1).body, { label: 'sam/my-change', taskId: 'task-123' });
  assert.equal(await h.run('reserve', 'staging', '--label', 'mine', '--task', 'T9'), EXIT.OK);
  assert.deepEqual(h.calls.at(-1).body, { label: 'mine', taskId: 'T9' });
  assert.equal(await h.run('release', 'staging'), EXIT.OK);
  assert.match(h.text(), /Released on staging: queue/);
  assert.ok(h.calls.every((call) => call.redirect === 'error'));
});

test('deploy when it is not your turn pushes nothing', async () => {
  const h = harness({
    routes: {
      'GET queue': [200, { queue: view({ position: 3, turnStarts: 's', turnEnds: 'e' }) }],
    },
  });
  assert.equal(await h.run('deploy', 'staging2'), EXIT.WAIT);
  assert.deepEqual(
    h.calls.map((c) => c.path),
    ['queue']
  );
  assert.ok(!h.gitCalls.some(([name]) => name === 'push'));
  assert.match(h.text(), /Not your turn on staging2[\s\S]*number 3/);
});

test('deploy happy path: push to agent/<branch> with the token in env only, deploy, follow to completion', async () => {
  const h = harness({
    routes: {
      ...myTurn,
      ...pushToken,
      'POST deploy': (body) => [
        202,
        { jobId: JOB, commit: body.commit, status: 'starting', holdExpiresAt: 'later' },
      ],
      [`GET jobs/${JOB}`]: [
        [200, { jobId: JOB, status: 'running', phase: 'build', phaseLabel: 'Building' }],
        [200, { jobId: JOB, status: 'running', phase: 'deploy', phaseLabel: 'Deploying' }],
        [
          200,
          {
            jobId: JOB,
            commit: COMMIT,
            status: 'completed',
            phase: null,
            failure: null,
            log: [],
            finishedAt: 'end',
          },
        ],
      ],
    },
  });
  assert.equal(await h.run('deploy', 'staging2', '--hold', '45', '--wait'), EXIT.OK);
  assert.deepEqual(
    h.calls.map((c) => `${c.method} ${c.path}`),
    [
      'GET queue',
      'POST push-token',
      'POST deploy',
      `GET jobs/${JOB}`,
      `GET jobs/${JOB}`,
      `GET jobs/${JOB}`,
    ]
  );
  assert.deepEqual(h.calls[2].body, { commit: COMMIT, holdMinutes: 45 });
  const [, remote, refspec, env] = h.gitCalls.find(([name]) => name === 'push');
  assert.equal(refspec, `+${COMMIT}:refs/heads/agent/sam/my-change`);
  assert.ok(!remote.includes(PUSH_TOKEN) && !refspec.includes(PUSH_TOKEN));
  assert.equal(env.GIT_CONFIG_KEY_0, `http.${remote}.extraHeader`);
  assert.equal(env.GIT_CONFIG_VALUE_0, `Authorization: Bearer ${PUSH_TOKEN}`);
  // staging2 is not checked for Durable Object migrations.
  assert.ok(!h.gitCalls.some(([name]) => name === 'fetchMain'));
  assert.match(h.text(), /Building[\s\S]*Deploying[\s\S]*Finished: completed/);
});

test('deploy refusals map to actionable messages and exit codes', async () => {
  for (const [status, body, code, pattern] of [
    [
      409,
      { error: 'NOT_YOUR_TURN', message: 'You are number 2', queue: view({ position: 2 }) },
      EXIT.WAIT,
      /NOT_YOUR_TURN[\s\S]*number 2/,
    ],
    [
      409,
      { error: 'JOB_RUNNING', message: 'A deployment is already running', jobId: JOB },
      EXIT.WAIT,
      new RegExp(`JOB_RUNNING.*${JOB}`),
    ],
    [
      422,
      { error: 'COMMIT_NOT_IN_INTERNAL_REPO', message: 'Push the commit first' },
      EXIT.REFUSED,
      /COMMIT_NOT_IN_INTERNAL_REPO.*run deploy again/,
    ],
    [
      409,
      { error: 'SOURCE_UNSUPPORTED', message: 'no protocol' },
      EXIT.REFUSED,
      /SOURCE_UNSUPPORTED.*rebase onto origin\/main/,
    ],
    [500, { error: 'INTERNAL', message: 'boom' }, EXIT.ERROR, /INTERNAL: boom \(HTTP 500\)/],
  ]) {
    const h = harness({ routes: { ...myTurn, ...pushToken, 'POST deploy': [status, body] } });
    assert.equal(await h.run('deploy', 'staging2'), code, body.error);
    assert.match(h.text(), pattern, body.error);
  }
});

test('a deploy the builder has not accepted yet keeps its recorded job and follows it', async () => {
  const recorded = {
    'POST deploy': [502, { error: 'BUILDER_UNAVAILABLE', message: 'not accepted yet', jobId: JOB }],
  };
  const waiting = harness({
    routes: {
      ...myTurn,
      ...pushToken,
      ...recorded,
      [`GET jobs/${JOB}`]: [
        [200, { jobId: JOB, status: 'queued' }],
        [200, { jobId: JOB, commit: COMMIT, status: 'completed', finishedAt: 'end' }],
      ],
    },
  });
  assert.equal(await waiting.run('deploy', 'staging2', '--wait'), EXIT.OK);
  assert.match(waiting.text(), new RegExp(`did not accept job ${JOB}[\\s\\S]*Finished: completed`));
  assert.equal(waiting.calls.filter((c) => c.path === `jobs/${JOB}`).length, 2);

  const noWait = harness({ routes: { ...myTurn, ...pushToken, ...recorded } });
  assert.equal(await noWait.run('deploy', 'staging2'), EXIT.OK);
  assert.match(noWait.text(), new RegExp(`job staging2 ${JOB} --wait`));

  const unrecorded = harness({
    routes: {
      ...myTurn,
      ...pushToken,
      'POST deploy': [502, { error: 'BUILDER_UNAVAILABLE', message: 'x' }],
    },
  });
  assert.equal(await unrecorded.run('deploy', 'staging2'), EXIT.ERROR);
});

test('a job that fails prints its step, reason and log tail', async () => {
  const h = harness({
    routes: {
      [`GET jobs/${JOB}`]: [
        200,
        {
          jobId: JOB,
          status: 'failed',
          phase: 'deploy',
          failure: { step: 'deploy', reason: 'timed-out', code: 1 },
          log: ['line one', 'line two'],
          finishedAt: 'end',
        },
      ],
    },
  });
  assert.equal(await h.run('job', 'staging', JOB, '--wait'), EXIT.JOB_FAILED);
  assert.match(
    h.text(),
    /Failure: step deploy, timed-out, code 1[\s\S]*line one[\s\S]*line two[\s\S]*Finished: failed/
  );
});

test('--wait stops before the token expires and prints the command that continues', async () => {
  let clock = NOW;
  const requestTimes = [];
  const h = harness({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    routes: {
      [`GET jobs/${JOB}`]: () => {
        requestTimes.push(clock);
        clock += 1000;
        return [200, { jobId: JOB, status: 'running', phase: 'build' }];
      },
    },
  });
  assert.equal(await h.run('job', 'staging', JOB, '--wait'), EXIT.RESUME);
  assert.match(h.text(), new RegExp(`staging-service.mjs job <installation> ${JOB} --wait`));
  assert.ok(requestTimes.length > 5, 'it kept polling while the token was valid');
  // Every request left at least the default 30 s margin before the token's expiry.
  assert.ok(requestTimes.every((time) => time <= NOW + 300000 - 30000));
});

test('a stalled sleep or a slow deploy never sends an expired token', async () => {
  let clock = NOW;
  const stalled = harness({
    now: () => clock,
    // The process is suspended during the sleep, well past the token's expiry.
    sleep: async () => {
      clock += 600000;
    },
    routes: { [`GET jobs/${JOB}`]: [200, { jobId: JOB, status: 'running', phase: 'build' }] },
  });
  assert.equal(await stalled.run('job', 'staging', JOB, '--wait'), EXIT.RESUME);
  assert.equal(stalled.calls.length, 1, 'no request after the token expired');

  clock = NOW;
  const slowDeploy = harness({
    now: () => clock,
    routes: {
      ...myTurn,
      ...pushToken,
      'POST deploy': () => {
        clock += 290000;
        return [202, { jobId: JOB, holdExpiresAt: 'x' }];
      },
    },
  });
  assert.equal(await slowDeploy.run('deploy', 'staging2', '--wait'), EXIT.RESUME);
  assert.ok(!slowDeploy.calls.some((c) => c.path === `jobs/${JOB}`));
  assert.match(slowDeploy.text(), new RegExp(`job <installation> ${JOB} --wait`));
});

test('deploy to primary staging refuses a commit that adds a Durable Object migration', async () => {
  const git = { show: (ref) => (ref === COMMIT ? TOML_WITH_MIGRATION : MAIN_TOML) };
  const refused = harness({ routes: { ...myTurn, ...pushToken }, git });
  assert.equal(await refused.run('deploy', 'staging'), EXIT.CHECK_REFUSED);
  assert.equal(refused.calls.length, 0, 'nothing is sent to the service');
  assert.match(
    refused.text(),
    new RegExp(`${NEXT_TAG}[\\s\\S]*staging2[\\s\\S]*--allow-do-migration`)
  );

  const allowed = harness({
    routes: { ...myTurn, ...pushToken, 'POST deploy': [202, { jobId: JOB, holdExpiresAt: 'x' }] },
    git,
  });
  assert.equal(await allowed.run('deploy', 'staging', '--allow-do-migration'), EXIT.OK);
  assert.match(allowed.text(), /overridden/);

  const plain = harness({
    routes: { ...myTurn, ...pushToken, 'POST deploy': [202, { jobId: JOB, holdExpiresAt: 'x' }] },
  });
  assert.equal(await plain.run('deploy', 'staging'), EXIT.OK);
  assert.ok(
    plain.gitCalls.some(([name]) => name === 'fetchMain'),
    'origin/main is fetched before comparing'
  );

  const toStaging2 = harness({
    routes: { ...myTurn, ...pushToken, 'POST deploy': [202, { jobId: JOB, holdExpiresAt: 'x' }] },
    git,
  });
  assert.equal(await toStaging2.run('deploy', 'staging2'), EXIT.OK);
});

test('no token is ever printed, even when the service or git echoes it', async () => {
  const echo = (status) => () => [
    status,
    { error: 'ECHO', message: `got Bearer ${TOKEN} and ${PUSH_TOKEN}` },
  ];
  const scenarios = [
    { routes: { 'GET queue': echo(500) }, argv: ['status', 'staging'] },
    {
      routes: { ...myTurn, ...pushToken, 'POST deploy': echo(409) },
      argv: ['deploy', 'staging2'],
      issued: true,
    },
    {
      routes: { ...myTurn, ...pushToken },
      argv: ['deploy', 'staging2'],
      issued: true,
      git: {
        push: (remote, refspec, env) => ({
          status: 128,
          output: `fatal: ${env.GIT_CONFIG_VALUE_0} rejected`,
        }),
      },
    },
    {
      routes: {
        [`GET jobs/${JOB}`]: [
          200,
          { jobId: JOB, status: 'failed', log: [`token=${TOKEN}`, PUSH_TOKEN] },
        ],
      },
      argv: ['job', 'staging', JOB],
    },
    {
      routes: {},
      argv: ['status', 'staging'],
      env: { STAGING_SERVICE_ORIGIN: 'https://other.example' },
    },
  ];
  // The push token can only be redacted once this process has received it (`issued`).
  for (const { argv, issued, ...options } of scenarios) {
    const h = harness(options);
    await h.run(...argv);
    const text = h.text();
    assert.ok(text.length > 0, argv.join(' '));
    assert.ok(!text.includes(TOKEN), `workload token printed by ${argv.join(' ')}`);
    if (issued) assert.ok(!text.includes(PUSH_TOKEN), `push token printed by ${argv.join(' ')}`);
    assert.ok(!text.includes(TOKEN.split('.')[2]), `token signature printed by ${argv.join(' ')}`);
  }
});

test('pushEnv keeps existing GIT_CONFIG entries, refuses redirects, withholds the workload token', () => {
  const env = pushEnv(
    {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'a.b',
      GIT_CONFIG_VALUE_0: 'c',
      SAM_OIDC_TOKEN: TOKEN,
      PATH: '/usr/bin',
    },
    'https://r.example/x.git',
    'tok'
  );
  assert.equal(env.GIT_CONFIG_COUNT, '3');
  assert.equal(env.GIT_CONFIG_KEY_0, 'a.b');
  assert.equal(env.GIT_CONFIG_KEY_1, 'http.https://r.example/x.git.extraHeader');
  assert.equal(env.GIT_CONFIG_VALUE_1, 'Authorization: Bearer tok');
  assert.equal(env.GIT_CONFIG_KEY_2, 'http.https://r.example/x.git.followRedirects');
  assert.equal(env.GIT_CONFIG_VALUE_2, 'false');
  assert.equal(env.SAM_OIDC_TOKEN, undefined);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(agentBranch('sam/my change..x'), 'agent/sam/my-change.x');
  assert.equal(agentBranch('-./feature/x./-'), 'agent/feature/x');
  assert.equal(agentBranch('a.lock/b'), 'agent/a-lock/b');
  assert.throws(() => agentBranch('///'), UsageError);
});

test('service-supplied text loses control characters; an origin override is announced', async () => {
  const h = harness({
    routes: {
      'GET queue': [
        200,
        {
          queue: view(
            {},
            {
              queue: [
                {
                  position: 1,
                  label: 'evil\u001b]8;;x\u0007label\u009b',
                  status: 'waiting',
                  turnStarts: 'a',
                  turnEnds: 'b',
                },
              ],
            }
          ),
        },
      ],
    },
    env: { STAGING_SERVICE_ORIGIN: ORIGIN },
  });
  assert.equal(await h.run('status', 'staging'), EXIT.OK);
  assert.match(h.text(), /evil\]8;;xlabel/);
  assert.doesNotMatch(h.text(), /[\u001b\u0007\u009b]/);
  assert.match(h.text(), /Using STAGING_SERVICE_ORIGIN/);
});

test('an installation whose baseDomain is not a hostname is refused', () => {
  for (const baseDomain of ['evil.example/path', 'x', '', 'a..b', 'host:8443'])
    assert.throws(
      () => resolveInstallation({ staging: { serviceOrigin: null, baseDomain } }, 'staging'),
      /baseDomain/,
      baseDomain
    );
});

/** The real smoke() with fetch, the Playwright preparation and the child process injected. */
function smokeHarness({
  env = {},
  status = 200,
  body = '{"success":true}',
  prepared = '/pw/cli.js',
  config = installations,
} = {}) {
  const printed = [];
  const out = createOutput({ out: (s) => printed.push(s), err: (s) => printed.push(s) });
  const requests = [];
  const runs = [];
  let prepares = 0;
  const deps = {
    env,
    out,
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (url.includes('/sign-out')) return new Response('{"success":true}');
      if (url.includes('/get-session')) return new Response('null');
      return new Response(body, {
        status,
        headers:
          status === 200
            ? { 'set-cookie': '__Secure-better-auth.session_token=fake-owned-cookie; Path=/' }
            : {},
      });
    },
    preparePlaywright: () => (prepares++, prepared),
    run: (args, childEnv) => (runs.push({ args, env: childEnv }), 0),
  };
  deps.createRequest = () => fakeSmokeRequest(deps.fetch);
  return {
    requests,
    runs,
    prepares: () => prepares,
    text: () => printed.join(''),
    smoke: (name, passThrough = []) => smoke(resolveInstallation(config, name), passThrough, deps),
  };
}

// Test adapter for Playwright's API; real serialization and cross-process reuse are covered
// by smoke-shared-auth.test.ts against a local HTTP server and Chromium.
function fakeSmokeRequest(fetch) {
  return {
    fetch: async (url, init) => {
      assert.equal(init.maxRedirects, 0);
      const response = await fetch(url, {
        ...init,
        redirect: 'error',
        body: typeof init.data === 'string' ? init.data : JSON.stringify(init.data),
      });
      return {
        ok: () => response.ok,
        status: () => response.status,
        headers: () => Object.fromEntries(response.headers),
        json: () => response.json(),
      };
    },
    storageState: async ({ path }) => writeFileSync(path, '{"cookies":[],"origins":[]}'),
    dispose: async () => {},
  };
}
// A fake token, built at runtime so secret scanners do not read it as a real key.
const SMOKE_TOKEN = `sam_test_${'smoke'.repeat(5)}`;

test('smoke: runs tests/smoke with native state and no source credentials in the child env', async () => {
  const h = smokeHarness({
    env: { SAM_PLAYWRIGHT_PRIMARY_USER: SMOKE_TOKEN, SAM_OIDC_TOKEN: TOKEN },
  });
  assert.equal(await h.smoke('staging', ['health.spec.ts', '--trace=on']), EXIT.OK);
  assert.equal(h.requests[0].url, 'https://api.sammy.party/api/auth/token-login');
  assert.equal(h.requests[0].init.redirect, 'error');
  assert.deepEqual(JSON.parse(h.requests[0].init.body), { token: SMOKE_TOKEN });
  const [{ args, env }] = h.runs;
  assert.deepEqual(args, [
    '/pw/cli.js',
    'test',
    `--config=${SMOKE_CONFIG}`,
    'health.spec.ts',
    '--trace=on',
    '--trace=off',
  ]);
  assert.ok(!args.some((arg) => arg.includes(SMOKE_TOKEN)));
  assert.equal(env.SMOKE_TEST_TOKEN, undefined);
  assert.equal(env.SAM_PLAYWRIGHT_PRIMARY_USER, undefined);
  assert.equal(env.SMOKE_TEST_URL, 'https://app.sammy.party');
  assert.equal(env.SMOKE_TEST_API_URL, 'https://api.sammy.party');
  assert.equal(existsSync(env.SMOKE_AUTH_STATE), false, 'private state removed after child');
  assert.equal(env.SAM_OIDC_TOKEN, undefined, 'the workload token never reaches test code');
  assert.ok(!h.text().includes(SMOKE_TOKEN));
});

test('smoke: checked-in staging2 auth selects workload identity and never falls back to a stored token', async () => {
  const h = smokeHarness({
    env: { SAM_OIDC_TOKEN: TOKEN, SAM_PLAYWRIGHT_PRIMARY_USER: SMOKE_TOKEN },
    config: readConfig(),
  });
  assert.equal(await h.smoke('staging2'), EXIT.OK);
  assert.equal(h.requests[0].url, 'https://api.sammy2.party/api/auth/workload-identity-login');
  assert.deepEqual(JSON.parse(h.requests[0].init.body), {
    token: TOKEN,
    target: readConfig().staging2.smokeAuth.target,
  });
  assert.equal(h.requests.filter((r) => r.url.endsWith('-login')).length, 1);
  assert.equal(h.runs[0].env.SAM_OIDC_TOKEN, undefined);
  const missing = smokeHarness({
    env: { SAM_PLAYWRIGHT_PRIMARY_USER: SMOKE_TOKEN },
    config: readConfig(),
  });
  assert.equal(await missing.smoke('staging2'), EXIT.USAGE);
  assert.equal(missing.requests.length, 0);
});

test('smoke: cancellation during state serialization revokes the session and never starts the suite', async () => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const calls = [];
    let path;
    const request = fakeSmokeRequest(async (url) => {
      calls.push(url);
      if (url.endsWith('token-login'))
        return new Response('{"success":true}', {
          headers: { 'set-cookie': 'better-auth.session_token=owned; Path=/' },
        });
      return new Response(url.includes('/get-session') ? 'null' : '{}');
    });
    const save = request.storageState;
    request.storageState = async (options) => {
      path = options.path;
      await save(options);
      process.emit(signal);
    };
    const result = await smoke(resolveInstallation(installations, 'staging'), [], {
      env: { SMOKE_TEST_TOKEN: SMOKE_TOKEN },
      out: createOutput({ out() {}, err() {} }),
      createRequest: async () => request,
      preparePlaywright: () => '/pw',
      run: () => assert.fail('cancelled owner must not start more work'),
    });
    assert.equal(result, signal === 'SIGINT' ? 130 : 143);
    assert.equal(calls.length, 3);
    assert.equal(existsSync(path), false);
  }
});

test('smoke: SMOKE_TEST_TOKEN wins; a refusal, a placeholder or no token runs nothing', async () => {
  const preferred = smokeHarness({
    env: { SMOKE_TEST_TOKEN: SMOKE_TOKEN, SAM_PLAYWRIGHT_PRIMARY_USER: 'other-token-value' },
  });
  assert.equal(await preferred.smoke('staging'), EXIT.OK);
  assert.equal(preferred.runs[0].env.SMOKE_TEST_TOKEN, undefined);
  assert.equal(JSON.parse(preferred.requests[0].init.body).token, SMOKE_TOKEN);
  assert.equal(preferred.requests[0].url, 'https://api.sammy.party/api/auth/token-login');

  const refused = smokeHarness({
    env: { SAM_PLAYWRIGHT_PRIMARY_USER: SMOKE_TOKEN },
    status: 401,
    body: `{"error":"UNAUTHORIZED","message":"Invalid token ${SMOKE_TOKEN}"}`,
  });
  assert.equal(await refused.smoke('staging'), EXIT.REFUSED);
  assert.match(refused.text(), /refuses smoke sign-in \(HTTP 401\)/);
  assert.ok(!refused.text().includes(SMOKE_TOKEN));
  assert.equal(refused.runs.length, 0);

  const placeholder = smokeHarness({
    env: { SAM_PLAYWRIGHT_PRIMARY_USER: '__SAM_SECRET_PLACEHOLDER_x' },
  });
  assert.equal(await placeholder.smoke('staging'), EXIT.USAGE);
  assert.match(placeholder.text(), /secretNames: \["SAM_PLAYWRIGHT_PRIMARY_USER"\]/);
  assert.equal(placeholder.requests.length, 0);

  const none = smokeHarness();
  assert.equal(await none.smoke('staging'), EXIT.USAGE);
  assert.equal(none.requests.length, 0);

  const noBrowser = smokeHarness({ env: { SMOKE_TEST_TOKEN: SMOKE_TOKEN }, prepared: null });
  assert.equal(await noBrowser.smoke('staging'), EXIT.ERROR);
  assert.equal(noBrowser.runs.length, 0);
});

test('smoke owner revokes only its own session after the suite, failures and cancellation', async () => {
  for (const outcome of [
    'pass',
    'prepare-null',
    'prepare-throw',
    'suite-fail',
    'suite-throw',
    'cancel',
  ]) {
    const active = new Set(['other-session']);
    const requests = [];
    const out = createOutput({ out() {}, err() {} });
    const deps = {
      env: { SMOKE_TEST_TOKEN: SMOKE_TOKEN },
      out,
      fetch: async (url, init) => {
        requests.push({ url, init });
        if (url.endsWith('token-login')) {
          active.add('owned');
          if (outcome === 'cancel') process.emit('SIGINT');
          return new Response('{"success":true}', {
            headers: { 'set-cookie': 'better-auth.session_token=owned; Path=/' },
          });
        }
        assert.equal(init.redirect, 'error');
        assert.equal(init.headers.Cookie, 'better-auth.session_token=owned');
        if (url.endsWith('sign-out')) {
          assert.equal(init.headers.Origin, 'https://api.sammy.party');
          assert.equal(init.headers['Content-Type'], 'application/json');
          assert.equal(init.body, '{}');
          active.delete('owned');
          return new Response('{}', {
            headers: { 'set-cookie': 'better-auth.session_token=; Max-Age=0' },
          });
        }
        assert.match(url, /get-session\?disableCookieCache=true&disableRefresh=true$/);
        return new Response(active.has('owned') ? '{"session":{}}' : 'null');
      },
      preparePlaywright: () => {
        assert.deepEqual([...active], ['other-session']);
        if (outcome === 'prepare-throw') throw new Error('prepare failed');
        return outcome === 'prepare-null' ? null : '/pw';
      },
      run: () => {
        assert.deepEqual([...active], ['other-session', 'owned']);
        if (outcome === 'suite-throw') throw new Error('suite failed');
        return outcome === 'suite-fail' ? 17 : 0;
      },
    };
    deps.createRequest = () => fakeSmokeRequest(deps.fetch);
    const invoke = () => smoke(resolveInstallation(installations, 'staging'), [], deps);
    if (outcome === 'prepare-throw') await assert.rejects(invoke, /failed/);
    else
      assert.equal(
        await invoke(),
        { pass: 0, 'prepare-null': 1, 'suite-throw': 1, 'suite-fail': 17, cancel: 130 }[outcome]
      );
    assert.deepEqual([...active], ['other-session']);
    assert.equal(requests.length, outcome.startsWith('prepare') ? 0 : 3);
  }
});

test('smoke cleanup refuses non-2xx, network errors, and a live or unverifiable server session without leaking data', async () => {
  for (const failure of [
    'signout-403',
    'signout-network',
    'still-live',
    'verify-503',
    'verify-malformed',
  ]) {
    const printed = [];
    const out = createOutput({ out: (s) => printed.push(s), err: (s) => printed.push(s) });
    let verified = false;
    let ran = false;
    const deps = {
      env: { SMOKE_TEST_TOKEN: SMOKE_TOKEN },
      out,
      fetch: async (url) => {
        if (url.endsWith('token-login'))
          return new Response('{"success":true}', {
            headers: { 'set-cookie': 'better-auth.session_token=COOKIE_CANARY; Path=/' },
          });
        if (url.endsWith('sign-out')) {
          if (failure === 'signout-network') throw new Error('COOKIE_CANARY');
          return new Response('COOKIE_CANARY', { status: failure === 'signout-403' ? 403 : 200 });
        }
        verified = true;
        return new Response(
          failure === 'still-live'
            ? '{"session":{}}'
            : failure === 'verify-malformed'
              ? 'COOKIE_CANARY'
              : 'null',
          {
            status: failure === 'verify-503' ? 503 : 200,
          }
        );
      },
      preparePlaywright: () => {
        return '/pw';
      },
      run: () => {
        ran = true;
      },
    };
    deps.createRequest = () => fakeSmokeRequest(deps.fetch);
    const result = await smoke(resolveInstallation(installations, 'staging'), [], deps);
    assert.equal(result, EXIT.ERROR, failure);
    assert.equal(verified, true, 'verification runs even after signout refusal');
    assert.equal(ran, true, 'cleanup happens after the child returns');
    assert.match(printed.join(''), /Smoke session cleanup failed/);
    assert.ok(!printed.join('').includes('COOKIE_CANARY'));
  }
});
