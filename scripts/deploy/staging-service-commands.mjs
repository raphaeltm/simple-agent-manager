// The subcommands of scripts/deploy/staging-service.mjs, with every side effect injected
// (`deps`: env, fetch, git, out, now, sleep, installations, smoke) so they run against a mocked
// service in staging-service.test.mjs.
import { parseArgs } from 'node:util';

import { checkCommit } from './check-staging-do-migrations.mjs';
import {
  agentBranch,
  createClient,
  describeQueue,
  EXIT,
  explainRefusal,
  followJob,
  holdMinutes,
  isSha,
  pushEnv,
  pushRemote,
  readToken,
  requireOrigin,
  resolveInstallation,
  timing,
  UsageError,
} from './staging-service-lib.mjs';

export const USAGE = `Usage: node scripts/deploy/staging-service.mjs <command> <installation> [options]

Installation: a registered name from scripts/deploy/staging-services.json.
Every command except smoke needs SAM_OIDC_TOKEN for audience = the service origin
(exec_with_secrets oidc); mint a fresh one per call.

  status  <installation>                      Holder, queue and your place
  reserve <installation> [--label L] [--task ID]
                                              Take or renew a place (label defaults to the branch,
                                              task to SAM_TASK_ID)
  deploy  <installation> [--commit SHA|HEAD] [--hold N] [--branch NAME] [--wait]
          [--allow-do-migration]              Check, push to agent/<branch>, deploy; --wait follows
                                              the job until it ends or the token nears expiry
  job     <installation> <jobId> [--wait]     A job's status, phase, failure and log tail
  release <installation>                      Give up the hold or your place
  smoke   <installation> [-- playwright args] Run tests/smoke against the installation with
                                              one shared Playwright storageState per run.
                                              Token: SMOKE_TEST_TOKEN or SAM_PLAYWRIGHT_PRIMARY_USER.
                                              Workload: smokeAuth in the registry, or SMOKE_AUTH_MODE=
                                              workload-identity and SMOKE_AUTH_TARGET. Pass a fresh
                                              SAM_OIDC_TOKEN for audience = https://api.<baseDomain>/
                                              api/auth/workload-identity-login (not the service).

Exit codes: 0 ok, 1 error, 2 usage, 3 Durable Object migration check refused, 4 wait (not your
turn, a job running, rate limited), 5 job failed, 6 service refused, 75 job still running: run
\`job <installation> <jobId> --wait\` again with a fresh token.`;

/** Each command and the options it accepts. */
const COMMAND_OPTIONS = {
  status: [],
  reserve: ['label', 'task'],
  deploy: ['commit', 'hold', 'branch', 'wait', 'allow-do-migration'],
  job: ['wait'],
  release: [],
  smoke: [],
};
const COMMANDS = new Set(Object.keys(COMMAND_OPTIONS));

export function parseCommand(argv) {
  const split = argv.indexOf('--');
  const own = split === -1 ? argv : argv.slice(0, split);
  const passThrough = split === -1 ? [] : argv.slice(split + 1);
  let parsed;
  try {
    parsed = parseArgs({
      args: own,
      allowPositionals: true,
      strict: true,
      options: {
        label: { type: 'string' },
        task: { type: 'string' },
        commit: { type: 'string' },
        hold: { type: 'string' },
        branch: { type: 'string' },
        wait: { type: 'boolean', default: false },
        'allow-do-migration': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const { values, positionals } = parsed;
  const [command, installation, ...extra] = positionals;
  if (values.help) return { command: 'help' };
  validateCommand({ command, installation, extra, values, passThrough });
  return {
    command,
    installation,
    jobId: extra[0],
    options: { ...values, hold: holdMinutes(values.hold) },
    passThrough,
  };
}

/** Refuses an unknown command, wrong positionals, or options the command does not take. */
function validateCommand({ command, installation, extra, values, passThrough }) {
  if (!COMMANDS.has(command)) throw new UsageError(`Unknown command '${command ?? ''}'`);
  const isJob = command === 'job';
  if (!installation || extra.length !== (isJob ? 1 : 0))
    throw new UsageError(
      isJob ? 'job needs <installation> <jobId>' : `${command} needs exactly <installation>`
    );
  const allowed = COMMAND_OPTIONS[command];
  const given = Object.entries(values).filter(
    ([name, value]) => name !== 'help' && value !== undefined && value !== false
  );
  for (const [name] of given)
    if (!allowed.includes(name)) throw new UsageError(`--${name} does not apply to ${command}`);
  if (passThrough.length && command !== 'smoke')
    throw new UsageError('Only smoke takes arguments after --');
  if (isJob && !/^[a-f0-9]{32}$/.test(extra[0]))
    throw new UsageError('jobId must be 32 hex characters');
}

/** Runs one command; returns the exit code. Never throws. */
export async function run(argv, deps) {
  const { out } = deps;
  try {
    const parsed = parseCommand(argv);
    if (parsed.command === 'help') {
      out.say(USAGE);
      return EXIT.OK;
    }
    const target = resolveInstallation(deps.installations, parsed.installation, deps.env);
    if (parsed.command === 'smoke') return await deps.smoke(target, parsed.passThrough);
    const origin = requireOrigin(target);
    if (target.overridden)
      out.warn(
        `Using STAGING_SERVICE_ORIGIN=${origin}, not the checked-in origin for ${target.name}.`
      );
    const { token, expiresAt } = readToken(deps.env, origin, deps.now());
    out.secret(token);
    const times = timing(deps.env);
    const call = createClient({ origin, token, fetch: deps.fetch, requestMs: times.requestMs });
    const context = { ...deps, ...times, parsed, target, origin, call, expiresAt };
    return await COMMAND_HANDLERS[parsed.command](context);
  } catch (error) {
    if (error instanceof UsageError) {
      out.warn(error.message);
      out.warn('Run with --help for usage.');
      return EXIT.USAGE;
    }
    out.warn(`Error: ${error?.message ?? error}`);
    return EXIT.ERROR;
  }
}

/** Prints a refusal with its queue (when there is one) and returns its exit code. */
function refusal(context, answer) {
  const { code, text } = explainRefusal(answer, context.origin);
  context.out.warn(text);
  if (answer.body?.queue)
    for (const line of describeQueue(answer.body.queue, answer.body.mode)) context.out.warn(line);
  return code;
}

async function status(context) {
  const answer = await context.call('GET', 'queue');
  if (answer.status !== 200) return refusal(context, answer);
  for (const line of describeQueue(answer.body.queue, answer.body.mode)) context.out.say(line);
  return EXIT.OK;
}

async function reserve(context) {
  const { options } = context.parsed;
  const label = options.label ?? safeBranch(context.git);
  const taskId = options.task ?? context.env.SAM_TASK_ID;
  const answer = await context.call('POST', 'queue/reserve', {
    ...(label ? { label: label.slice(0, 120) } : {}),
    ...(taskId ? { taskId } : {}),
  });
  if (answer.status !== 200) return refusal(context, answer);
  context.out.say(`Reservation on ${context.target.name}: ${answer.body.reservation}`);
  for (const line of describeQueue(answer.body.queue, answer.body.mode)) context.out.say(line);
  return EXIT.OK;
}

async function release(context) {
  const answer = await context.call('POST', 'queue/release', {});
  if (answer.status !== 200) return refusal(context, answer);
  context.out.say(`Released on ${context.target.name}: ${answer.body.released}`);
  for (const line of describeQueue(answer.body.queue, answer.body.mode)) context.out.say(line);
  return EXIT.OK;
}

async function job(context) {
  return followJob({
    ...jobArgs(context),
    jobId: context.parsed.jobId,
    wait: context.parsed.options.wait,
  });
}

function jobArgs(context) {
  return {
    call: context.call,
    origin: context.origin,
    expiresAt: context.expiresAt,
    now: context.now,
    sleep: context.sleep,
    pollMs: context.pollMs,
    marginMs: context.marginMs,
    out: context.out,
  };
}

function safeBranch(git) {
  try {
    const branch = git.currentBranch();
    return branch && branch !== 'HEAD' ? branch : undefined;
  } catch {
    return undefined;
  }
}

async function deploy(context) {
  const { git, out, target, parsed } = context;
  const { options } = parsed;
  const commit = git.revParse(options.commit ?? 'HEAD');
  if (!isSha(commit))
    throw new Error(`Could not resolve ${options.commit ?? 'HEAD'} to a full commit SHA`);

  // 1. The Durable Object migration check (primary staging only; the service does not run it).
  const migrationRefusal = checkCommit({ installation: target.name, commit, git });
  if (migrationRefusal) {
    if (!options['allow-do-migration']) {
      out.warn(`Durable Object migration check: ${migrationRefusal}`);
      out.warn(
        'Not deployed. Pass --allow-do-migration only if you will restore staging yourself.'
      );
      return EXIT.CHECK_REFUSED;
    }
    out.warn(
      `Durable Object migration check overridden (--allow-do-migration): ${migrationRefusal}`
    );
  }

  // 2. The turn, before pushing anything.
  const queue = await context.call('GET', 'queue');
  if (queue.status !== 200) return refusal(context, queue);
  if (!queue.body.queue?.you?.mayDeploy) {
    out.warn(`Not your turn on ${target.name}.`);
    for (const line of describeQueue(queue.body.queue, queue.body.mode)) out.warn(line);
    return EXIT.WAIT;
  }

  // 3. Push the commit to agent/<branch> in the internal repo.
  const branch = agentBranch(options.branch ?? safeBranch(git) ?? `sha-${commit.slice(0, 12)}`);
  const push = await context.call('POST', 'push-token', {});
  if (push.status !== 200) return refusal(context, push);
  out.secret(push.body.token);
  if (typeof push.body.token !== 'string' || !push.body.token)
    throw new Error('The service returned no push token');
  const remote = pushRemote(push.body.remote);
  out.say(`Pushing ${commit} to ${branch} on ${target.name}'s internal repo`);
  const pushed = git.push(
    remote,
    `+${commit}:refs/heads/${branch}`,
    pushEnv(context.env, remote, push.body.token)
  );
  if (pushed.output) out.say(pushed.output.trimEnd());
  if (pushed.status !== 0) {
    out.warn(`git push failed (exit ${pushed.status}). Nothing was deployed.`);
    return EXIT.ERROR;
  }

  // 4. Deploy.
  const started = await context.call('POST', 'deploy', {
    commit,
    ...(options.hold === undefined ? {} : { holdMinutes: options.hold }),
  });
  // 502 BUILDER_UNAVAILABLE with a jobId: the job is recorded and the slot held; any job status
  // call retries the start (agent-deploy.ts), so it is followed like a started job.
  const recorded = started.status === 502 && typeof started.body?.jobId === 'string';
  if (started.status !== 202 && !recorded) return refusal(context, started);
  const { jobId } = started.body;
  if (recorded)
    out.warn(
      `The builder did not accept job ${jobId} yet; the job is recorded and following it retries the start.`
    );
  else
    out.say(
      `Deploying ${commit} to ${target.name}: job ${jobId}, slot held until ${started.body.holdExpiresAt}`
    );
  if (!options.wait) {
    out.say(
      `Follow it with: node scripts/deploy/staging-service.mjs job ${target.name} ${jobId} --wait`
    );
    return EXIT.OK;
  }
  return followJob({ ...jobArgs(context), jobId, wait: true });
}

const COMMAND_HANDLERS = { status, reserve, release, job, deploy };
