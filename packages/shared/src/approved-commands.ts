import * as v from 'valibot';

// Wire-format bounds. Execution and admission limits are enforced separately.
const commandName = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/));
const argv = v.pipe(
  v.array(
    v.pipe(
      v.string(),
      v.maxBytes(4096),
      v.check((value) => !value.includes('\0'))
    )
  ),
  v.minLength(1),
  v.maxLength(64),
  // The supervisor launches through env. Reject options and variable assignments.
  v.check(([file]) => !!file?.trim() && !file.startsWith('-') && !file.includes('='))
);

// All commands run from the workspace project root. Exit zero means success.
// The secret label identifies a value supplied by the owner for this revision
// only. The runner uses one fixed environment key, never a caller-selected name.
export const APPROVED_COMMAND_SECRET_ENV = 'SAM_COMMAND_SECRET';
const command = v.strictObject({
  name: commandName,
  argv,
  setupArgv: v.optional(argv),
  requires: v.pipe(v.array(commandName), v.maxLength(32)),
  timeoutMs: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  secretName: v.optional(
    v.pipe(
      commandName,
      v.check((name) => name !== 'constructor' && name !== 'prototype')
    )
  ),
});

export type ApprovedCommandDefinition = v.InferOutput<typeof command>;

function validDependencies(commands: ApprovedCommandDefinition[]): boolean {
  const remaining = new Map(commands.map((c) => [c.name, c.requires]));
  if (remaining.size !== commands.length) return false;
  for (const c of commands) {
    if (new Set(c.requires).size !== c.requires.length || (c.secretName && !c.requires.length))
      return false;
    if (c.requires.some((name) => !remaining.has(name))) return false;
  }
  while (remaining.size) {
    const before = remaining.size;
    for (const [name, requires] of remaining) {
      if (requires.every((dep) => !remaining.has(dep))) remaining.delete(name);
    }
    if (remaining.size === before) return false;
  }
  return true;
}

export const approvedCommandsSchema = v.pipe(
  v.array(command),
  v.minLength(1),
  v.maxLength(32),
  v.check(
    validDependencies,
    'Use unique names and prerequisites, no cycles, and at least one prerequisite for each secret.'
  )
);

export type CommandRunStatus =
  'running' | 'passed' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted';
export interface CommandEvidence {
  id: string;
  name: string;
  revisionId: string;
  status: CommandRunStatus;
  commitSha: string | null;
  prerequisiteIds: string[];
}

export type CommandEligibility =
  | { ok: false; blockedBy: string }
  | { ok: true; commitSha: string | null; prerequisiteIds: string[] };

/**
 * Supply one latest attempt per command in the active grant, including failures.
 * A new ancestor invalidates every pass that depended on its previous attempt.
 * The VM must independently verify a clean checkout at the returned commit.
 */
export function commandPrerequisites(
  commands: readonly ApprovedCommandDefinition[],
  name: string,
  revisionId: string,
  latest: readonly CommandEvidence[]
): CommandEligibility {
  const byName = new Map(commands.map((c) => [c.name, c]));
  const attempts = new Map(latest.map((r) => [r.name, r]));
  const target = byName.get(name);
  if (!target || attempts.size !== latest.length) return { ok: false, blockedBy: name };
  const verified = new Set<string>();
  const visiting = new Set<string>();
  let commitSha: string | null = null;
  function verify(key: string): string | null {
    if (verified.has(key)) return null;
    const def = byName.get(key);
    const run = attempts.get(key);
    if (
      !def ||
      !run ||
      visiting.has(key) ||
      run.revisionId !== revisionId ||
      run.status !== 'passed' ||
      !run.commitSha ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(run.commitSha) ||
      (commitSha !== null && commitSha !== run.commitSha)
    )
      return key;
    commitSha = run.commitSha;
    visiting.add(key);
    if (run.prerequisiteIds.length !== def.requires.length) return key;
    for (const [index, dep] of def.requires.entries()) {
      const blocked = verify(dep);
      if (blocked) return blocked;
      if (attempts.get(dep)?.id !== run.prerequisiteIds[index]) return key;
    }
    visiting.delete(key);
    verified.add(key);
    return null;
  }
  const prerequisiteIds: string[] = [];
  for (const dep of target.requires) {
    const blocked = verify(dep);
    const run = attempts.get(dep);
    if (blocked || !run) return { ok: false, blockedBy: blocked ?? dep };
    prerequisiteIds.push(run.id);
  }
  return { ok: true, commitSha, prerequisiteIds };
}

export interface CommandRevision {
  id: string;
  agent: string;
  commands: ApprovedCommandDefinition[];
  createdAt: string;
}
/** What SAM changed in a command's output. Means the same as in an exec_with_secrets result. */
export interface CommandOutputFlags {
  /** The exact value of the command's key was replaced. */
  redacted?: boolean;
  /** Other text that looks like a credential was masked. */
  patternRedacted?: boolean;
  /** Only the end of the output is kept; earlier text was dropped. */
  truncated?: boolean;
}
export interface ApprovedCommandRun extends CommandEvidence, CommandOutputFlags {
  startedAt: string;
  finishedAt: string | null;
  message: string;
  /** The bounded, redacted end of the output. The flags above are set when this is. */
  output?: string;
}

// GET /api/projects/:projectId/sessions/:sessionId/approved-commands
export interface ApprovedCommandsView {
  active: CommandRevision | null;
  pending: CommandRevision | null;
  canDecide: boolean;
  unavailableReason: string | null;
  eligibility: Record<string, CommandEligibility>;
  runs: ApprovedCommandRun[];
  hasMoreRuns: boolean;
}

// POST to the same endpoint. Owner only. No secret values in responses.
export type ApprovedCommandsAction =
  | {
      action: 'approve';
      revisionId: string;
      secrets: Record<string, string>;
      /** Required with a key: the owner was told that its command's output is returned and kept. */
      outputReturned?: true;
    }
  | { action: 'decline' | 'revoke'; revisionId: string }
  | { action: 'cancel'; runId: string };

// POST /workspaces/:workspaceId/mcp/approved-commands. Management channel only.
// GET /:runId and POST /:runId/cancel require ?agentSessionId= on that base.
export interface ApprovedCommandJob {
  runId: string;
  agentSessionId: string;
  projectId: string;
  taskId: string;
  userId: string;
  revisionId: string;
  command: ApprovedCommandDefinition;
  expectedSha: string | null;
}
export interface ApprovedCommandResult extends CommandOutputFlags {
  runId: string;
  status: CommandRunStatus;
  commitSha: string | null;
  reason:
    | 'running'
    | 'completed'
    | 'dirty'
    | 'changed'
    | 'git_unavailable'
    | 'setup_failed'
    | 'denied'
    | 'command_failed'
    | 'timed_out'
    | 'cancelled'
    | 'interrupted';
  output?: string;
}

// VM callbacks POST /api/workspaces/:workspaceId/approved-commands/:runId/{authorize,finish}
// with workspace callback auth. Authorize immediately before exec, even for
// ordinary commands. Finish takes ApprovedCommandResult and returns {ok:true}.
export interface ApprovedCommandAuthorization {
  agentSessionId: string;
  revisionId: string;
  commitSha: string;
}
export interface ApprovedCommandLaunch {
  allowed: true;
  secret?: string;
}
