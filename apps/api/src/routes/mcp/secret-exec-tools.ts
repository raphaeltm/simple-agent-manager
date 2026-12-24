import {
  DEFAULT_SECRET_EXEC_TIMEOUT_MS,
  type SecretExecRequest,
  type SecretExecResult,
  WORKLOAD_IDENTITY_AUDIENCE_MAX_LENGTH,
  WORKLOAD_IDENTITY_TOKEN_ENV,
} from '@simple-agent-manager/shared';
import { drizzle } from 'drizzle-orm/d1';
import * as v from 'valibot';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { getCredentialEncryptionKey } from '../../lib/secrets';
import { errors } from '../../middleware/error';
import {
  buildGitHubJobEnvironment,
  GITHUB_JOB_RESERVED_ENV_NAMES,
} from '../../services/github-job-environment';
import { recordOperationalJob } from '../../services/operational-job-observations';
import { UNSUPPORTED_SECRET_EXEC_ENV_NAMES } from '../../services/secret-exec-env-names';
import { getWorkloadIdentityMetadata } from '../../services/workload-identity-context';
import {
  signWorkloadIdentityToken,
  validateWorkloadAudience,
} from '../../services/workload-identity-token';
import {
  type GitHubTokenRefusal,
  gitHubTokenRefusal,
  gitHubTokenRefusalCause,
  mintWorkspaceGitHubToken,
} from '../../services/workspace-github-token';
import {
  getSecretExecutionEnv,
  resolveWorkspaceRuntimeAssetContext,
} from '../../services/workspace-runtime-assets';
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  jsonRpcError,
  type JsonRpcResponse,
  jsonRpcSuccess,
  type McpTokenData,
} from './_helpers';
import {
  SECRET_EXEC_FAILURES,
  secretExecFailure,
  secretExecFailureCause,
} from './secret-exec-failures';
import { proxySecretExecOnVm } from './workspace-tools';

const literal = v.pipe(
  v.string(),
  v.check((s) => !s.includes('\0'))
);
const unsupportedEnvNames = UNSUPPORTED_SECRET_EXEC_ENV_NAMES;
const envKey = v.pipe(v.string(), v.regex(/^[A-Za-z_][A-Za-z0-9_]*$/));
const waitMs = v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)));
export const SecretExecSchema = v.pipe(
  v.strictObject({
    argv: v.optional(v.pipe(v.array(literal), v.minLength(1))),
    command: v.optional(literal),
    shell: v.optional(v.picklist(['bash', 'sh'])),
    secretNames: v.array(envKey),
    oidc: v.optional(
      v.strictObject({
        audience: v.pipe(
          literal,
          v.minLength(1),
          v.maxLength(WORKLOAD_IDENTITY_AUDIENCE_MAX_LENGTH)
        ),
      })
    ),
    github: v.optional(v.strictObject({ access: v.picklist(['read', 'write']) })),
    cwd: v.optional(
      v.pipe(
        literal,
        v.check((s) => s.startsWith('/'))
      )
    ),
    env: v.optional(v.record(envKey, literal)),
    timeoutMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
    waitMs,
    idempotencyKey: v.optional(v.pipe(literal, v.minLength(1))),
  }),
  v.check((r) => (r.argv !== undefined) !== (r.command !== undefined)),
  v.check((r) => (r.command !== undefined ? r.shell !== undefined : r.shell === undefined)),
  v.check(
    (r) =>
      ![...r.secretNames, ...Object.keys(r.env ?? {})].some((name) => unsupportedEnvNames.has(name))
  )
);
const jobId = v.pipe(v.string(), v.regex(/^sx-[a-f0-9]{64}$/));
const JobSchema = v.strictObject({ jobId });
const JobStatusSchema = v.strictObject({ jobId, waitMs });

const ResultSchema = v.object({
  jobId: v.string(),
  status: v.picklist(['running', 'completed', 'failed', 'cancelled', 'timed_out', 'interrupted']),
  stdout: v.string(),
  stderr: v.string(),
  exitCode: v.number(),
  timedOut: v.boolean(),
  redacted: v.boolean(),
  patternRedacted: v.optional(v.boolean()),
  truncated: v.boolean(),
  execution: v.object({
    containerId: v.string(),
    user: v.string(),
    cwd: v.string(),
    environmentMode: v.picklist(['placeholder', 'legacy']),
    secretNames: v.optional(v.array(envKey)),
    actorUserId: v.optional(v.string()),
    workspaceId: v.optional(v.string()),
    agentSessionId: v.optional(v.string()),
    projectId: v.optional(v.string()),
    taskId: v.optional(v.string()),
    commandMode: v.optional(v.picklist(['argv', 'bash', 'sh'])),
    commandFingerprint: v.optional(v.string()),
    startedAt: v.optional(v.string()),
    completedAt: v.optional(v.string()),
  }),
}) satisfies v.GenericSchema<SecretExecResult>;

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, '0')).join('');
}
/** What makes two requests the same command. waitMs is left out: it only changes how long to wait. */
function stableRequest(request: SecretExecRequest): string {
  return JSON.stringify({
    argv: request.argv,
    command: request.command,
    shell: request.shell,
    cwd: request.cwd,
    secretNames: [...new Set(request.secretNames)].sort((a, b) => {
      if (a === b) return 0;
      return a < b ? -1 : 1;
    }),
    env: Object.fromEntries(
      Object.entries(request.env ?? {}).sort(([a], [b]) => a.localeCompare(b))
    ),
    timeoutMs: request.timeoutMs,
    oidc: request.oidc,
    github: request.github,
  });
}

/** What the agent is told. Fixed text only: an upstream message can carry credential material. */
const GITHUB_REFUSAL_MESSAGES: Record<GitHubTokenRefusal, string> = {
  not_github_repository: 'this project’s repository is not on GitHub.',
  app_not_installed:
    'the SAM GitHub App is not set up for this repository. A project owner can reconnect it in the project settings.',
  owner_sign_in_required:
    'the person this chat runs for must sign in to SAM with GitHub again. Ask them, then retry.',
  repository_access_revoked:
    'GitHub did not confirm that the person this chat runs for can still access this repository, or the SAM GitHub App no longer includes it.',
  profile_policy_no_write:
    'this chat’s agent profile allows no GitHub write access. Use access "read", or ask a person to change the profile’s GitHub access.',
  profile_policy_invalid:
    'this chat’s agent profile has a GitHub access setting that cannot be applied. Ask a person to save it again.',
  github_refused:
    'GitHub refused the token request. The profile may ask for a permission the GitHub App does not have.',
  github_unavailable: 'GitHub is unavailable or rate limiting. Retry in a few minutes.',
  internal_error: 'SAM could not get a token. Retry once, then report it.',
};

/** A keyed request may be a retry of a call that did start the command before its answer was lost. */
const notStarted = (request: SecretExecRequest) =>
  request.idempotencyKey
    ? 'This call did not start the command. If an earlier call with this idempotencyKey got no answer, that one may have run it: check before you repeat the change, and keep the same key.'
    : 'The command did not run.';

/** A request problem `github` adds, or null. Checked before anything is resolved or minted. */
function gitHubRequestProblem(request: SecretExecRequest): string | null {
  if (!request.github) return null;
  if (request.github.access === 'write' && !request.idempotencyKey) {
    return 'github access "write" requires an idempotencyKey, so a retried call cannot repeat the change';
  }
  const named = new Set([...request.secretNames, ...Object.keys(request.env ?? {})]);
  const reserved = GITHUB_JOB_RESERVED_ENV_NAMES.find((name) => named.has(name));
  return reserved ? `github sets ${reserved} itself: remove it from secretNames and env` : null;
}
/** Future decision/classifier seam: validation and authorization precede secret resolution. */
export async function handleSecretExec(
  requestId: string | number | null,
  params: Record<string, unknown>,
  token: McpTokenData,
  env: Env,
  operation: 'start' | 'status' | 'cancel'
): Promise<JsonRpcResponse> {
  if (!token.workspaceId || !token.agentSessionId) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'A running workspace and agent session are required'
    );
  }
  const input = { workspaceId: token.workspaceId, agentSessionId: token.agentSessionId };
  try {
    const db = drizzle(env.DATABASE, { schema });
    const context = await resolveWorkspaceRuntimeAssetContext(db, input);
    if (context.userId !== token.userId || context.projectId !== token.projectId) {
      throw errors.forbidden('Execution scope does not match session');
    }
    let result: unknown;
    if (operation === 'start') {
      const parsed = v.safeParse(SecretExecSchema, params);
      if (!parsed.success)
        return jsonRpcError(
          requestId,
          INVALID_PARAMS,
          'Invalid execution request: use exactly argv or command with explicit bash/sh; names, cwd, env and timeout must be valid'
        );
      const request = parsed.output;
      if (request.oidc) {
        try {
          validateWorkloadAudience(request.oidc.audience);
        } catch {
          return jsonRpcError(
            requestId,
            INVALID_PARAMS,
            'OIDC audience must be a nonempty external audience without whitespace'
          );
        }
      }
      const gitHubProblem = gitHubRequestProblem(request);
      if (gitHubProblem) return jsonRpcError(requestId, INVALID_PARAMS, gitHubProblem);
      const fingerprint = await hash(stableRequest(request));
      const jobId = `sx-${await hash(`${token.workspaceId}\0${token.agentSessionId}\0${request.idempotencyKey ?? crypto.randomUUID()}`)}`;
      let { envVars } = await getSecretExecutionEnv(
        db,
        input,
        getCredentialEncryptionKey(env),
        request.secretNames
      );
      for (const item of envVars) {
        if (unsupportedEnvNames.has(item.key)) {
          return jsonRpcError(
            requestId,
            INVALID_PARAMS,
            'Managed environment contains an unsupported shell variable name'
          );
        }
        if (item.isSecret && Object.hasOwn(request.env ?? {}, item.key)) {
          return jsonRpcError(
            requestId,
            INVALID_PARAMS,
            'Managed secret names cannot be overridden through env'
          );
        }
      }
      const selectedNames = [...new Set(request.secretNames)];
      if (request.oidc) {
        if (!token.chatSessionId) throw errors.forbidden('OIDC requires a linked chat session');
        const identity = await getWorkloadIdentityMetadata(
          env,
          token.projectId,
          token.chatSessionId,
          token
        );
        const value = await signWorkloadIdentityToken(env, identity.claims, request.oidc.audience);
        envVars.push({ key: WORKLOAD_IDENTITY_TOKEN_ENV, value, isSecret: true });
        selectedNames.push(WORKLOAD_IDENTITY_TOKEN_ENV);
      }
      let jobEnv = request.env;
      if (request.github) {
        const { access } = request.github;
        const details = {
          workspaceId: token.workspaceId,
          projectId: token.projectId,
          userId: token.userId,
          agentSessionId: token.agentSessionId,
          profileId: context.agentProfileId,
          jobId,
          access,
        };
        let minted: { token: string; expiresAt: string };
        try {
          minted = await mintWorkspaceGitHubToken(env, db, {
            workspaceId: token.workspaceId,
            // The running session's profile, which can differ from the workspace's.
            profileId: context.agentProfileId,
            access,
            minRemainingSeconds: (request.timeoutMs ?? DEFAULT_SECRET_EXEC_TIMEOUT_MS) / 1000,
          });
        } catch (err) {
          const reason = gitHubTokenRefusal(err);
          log.warn('secret_exec.github_token_refused', {
            ...details,
            reason,
            ...gitHubTokenRefusalCause(err),
          });
          return jsonRpcError(
            requestId,
            INTERNAL_ERROR,
            `No GitHub token (${reason}): ${GITHUB_REFUSAL_MESSAGES[reason]} ${notStarted(request)}`
          );
        }
        log.info('secret_exec.github_token_issued', { ...details, expiresAt: minted.expiresAt });
        const gitHub = buildGitHubJobEnvironment(
          minted.token,
          request.env?.GIT_CONFIG_PARAMETERS ??
            envVars.find((item) => item.key === 'GIT_CONFIG_PARAMETERS' && !item.isSecret)?.value
        );
        // The minted token replaces a stored variable of the same name for this job.
        const injected = new Set([
          ...gitHub.secrets.map((item) => item.key),
          ...Object.keys(gitHub.env),
        ]);
        envVars = [...envVars.filter((item) => !injected.has(item.key)), ...gitHub.secrets];
        selectedNames.push(...gitHub.secrets.map((item) => item.key));
        jobEnv = { ...request.env, ...gitHub.env };
      }
      const body = {
        jobId,
        agentSessionId: token.agentSessionId,
        userId: token.userId,
        projectId: token.projectId,
        taskId: token.taskId,
        fingerprint,
        argv: request.argv,
        command: request.command,
        shell: request.shell,
        cwd: request.cwd,
        env: jobEnv,
        timeoutMs: request.timeoutMs,
        secretNames: selectedNames,
        managedEnv: envVars,
      };
      result = await proxySecretExecOnVm(env, token, 'start', jobId, body, request.waitMs);
    } else {
      const parsed = v.safeParse(operation === 'status' ? JobStatusSchema : JobSchema, params);
      if (!parsed.success)
        return jsonRpcError(requestId, INVALID_PARAMS, 'Invalid execution jobId or waitMs');
      const job: v.InferOutput<typeof JobStatusSchema> = parsed.output;
      result = await proxySecretExecOnVm(env, token, operation, job.jobId, undefined, job.waitMs);
    }
    const snapshot = v.safeParse(ResultSchema, result);
    if (!snapshot.success) throw new Error('Invalid execution response');
    if (token.chatSessionId) {
      // Metadata capture must never change an already-executed command's outcome.
      try {
        await recordOperationalJob(
          env,
          {
            projectId: token.projectId,
            chatSessionId: token.chatSessionId,
            userId: token.userId,
            workspaceId: token.workspaceId,
            agentSessionId: token.agentSessionId,
          },
          snapshot.output
        );
      } catch {
        /* Read surfaces explicitly disclose incomplete observation coverage. */
      }
    }
    return jsonRpcSuccess(requestId, {
      content: [{ type: 'text', text: JSON.stringify(snapshot.output) }],
    });
  } catch (err) {
    // No remote body/exception echo: transport and decryption failures can carry secrets.
    const failure = secretExecFailure(err);
    log.warn('secret_exec.failed', {
      operation,
      workspaceId: token.workspaceId,
      projectId: token.projectId,
      agentSessionId: token.agentSessionId,
      ...secretExecFailureCause(err),
    });
    if (failure) {
      return jsonRpcError(
        requestId,
        INTERNAL_ERROR,
        `Secret execution refused (${failure}): ${SECRET_EXEC_FAILURES[failure]}`
      );
    }
    return jsonRpcError(
      requestId,
      INTERNAL_ERROR,
      'Secret execution unavailable: verify the active session, selected names and VM compatibility'
    );
  }
}
