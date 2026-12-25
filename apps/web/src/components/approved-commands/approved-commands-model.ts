/**
 * Pure helpers for the approved-commands panel and its inbox review: how a revision, a run and
 * an eligibility read, and what changed between the active revision and a pending one.
 *
 * Nothing here invents policy. Every rule shown to the owner comes from the shared contract
 * (`packages/shared/src/approved-commands.ts`): commands run from the project root, exit zero is
 * success, a key's exact value is redacted from the output, and passes need a clean commit.
 */
import type {
  ApprovedCommandDefinition,
  ApprovedCommandsView,
  CommandEligibility,
  CommandRevision,
  CommandRunStatus,
  InboxItem,
} from '@simple-agent-manager/shared';
import type { ChipTone } from '@simple-agent-manager/ui';

/** The server-created inbox link that marks a review as a command revision review. */
export const COMMAND_REVISION_LINK_KIND = 'command_revision';

/** The revision an inbox review asks about, or null when it is an ordinary review. */
export function commandRevisionLinkId(item: Pick<InboxItem, 'links'>): string | null {
  const link = item.links.find((candidate) => candidate.kind === COMMAND_REVISION_LINK_KIND);
  return link?.id ? link.id : null;
}

/**
 * Whether the inbox item names the revision the server says is pending for its chat. An agent
 * cannot approve anything through a generic review, so a stale or mismatched link only reads.
 */
export function isVerifiedPendingRevision(
  view: ApprovedCommandsView | undefined,
  revisionId: string
): view is ApprovedCommandsView & { pending: CommandRevision } {
  return !!view?.pending && view.pending.id === revisionId;
}

/** Every reserved-secret label a revision needs, in first-use order, once each. */
export function secretLabels(revision: Pick<CommandRevision, 'commands'>): string[] {
  const labels: string[] = [];
  for (const command of revision.commands) {
    if (command.secretName && !labels.includes(command.secretName)) labels.push(command.secretName);
  }
  return labels;
}

/** "45 s", "5 min", "1 h 30 min": a command's time limit as a person reads it. */
export function formatTimeout(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return mins ? `${hours} h ${mins} min` : `${hours} h`;
}

const SAFE_ARG = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * One argument exactly as the runner receives it. Arguments that a shell would split or expand
 * are single-quoted, so what the owner reads is unambiguous. The runner never uses a shell.
 */
export function quoteArg(arg: string): string {
  if (arg.length > 0 && SAFE_ARG.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function formatArgv(argv: readonly string[]): string {
  return argv.map(quoteArg).join(' ');
}

export type CommandChange = 'added' | 'removed' | 'changed' | 'unchanged';

export type CommandField = 'argv' | 'setupArgv' | 'requires' | 'timeoutMs' | 'secretName';

export const COMMAND_FIELD_LABEL: Record<CommandField, string> = {
  argv: 'Command',
  setupArgv: 'Setup',
  requires: 'Prerequisites',
  timeoutMs: 'Time limit',
  secretName: 'Secret',
};

export interface CommandDiffEntry {
  name: string;
  change: CommandChange;
  /** The proposed definition; for a removed command, the definition being retired. */
  command: ApprovedCommandDefinition;
  /** Only for `changed`: the active definition it replaces. */
  previous: ApprovedCommandDefinition | null;
  changedFields: CommandField[];
}

function sameList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a || !b) return a === b;
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function changedFields(
  next: ApprovedCommandDefinition,
  prev: ApprovedCommandDefinition
): CommandField[] {
  const fields: CommandField[] = [];
  if (!sameList(next.argv, prev.argv)) fields.push('argv');
  if (!sameList(next.setupArgv, prev.setupArgv)) fields.push('setupArgv');
  if (!sameList(next.requires, prev.requires)) fields.push('requires');
  if (next.timeoutMs !== prev.timeoutMs) fields.push('timeoutMs');
  if (next.secretName !== prev.secretName) fields.push('secretName');
  return fields;
}

/**
 * What a pending revision changes relative to the active one, in the pending revision's order
 * with removed commands last. With no active revision every command is `added`.
 */
export function diffRevisions(
  active: Pick<CommandRevision, 'commands'> | null,
  pending: Pick<CommandRevision, 'commands'>
): CommandDiffEntry[] {
  const before = new Map((active?.commands ?? []).map((command) => [command.name, command]));
  const entries: CommandDiffEntry[] = pending.commands.map((command) => {
    const previous = before.get(command.name);
    if (!previous)
      return { name: command.name, change: 'added', command, previous: null, changedFields: [] };
    const fields = changedFields(command, previous);
    return {
      name: command.name,
      change: fields.length ? 'changed' : 'unchanged',
      command,
      previous: fields.length ? previous : null,
      changedFields: fields,
    };
  });
  const kept = new Set(pending.commands.map((command) => command.name));
  for (const command of active?.commands ?? []) {
    if (!kept.has(command.name))
      entries.push({
        name: command.name,
        change: 'removed',
        command,
        previous: null,
        changedFields: [],
      });
  }
  return entries;
}

export const CHANGE_META: Record<
  Exclude<CommandChange, 'unchanged'>,
  { label: string; tone: ChipTone }
> = {
  added: { label: 'New', tone: 'info' },
  // Never amber: SAM Glass keeps it for "waiting on you" (rule 80).
  changed: { label: 'Changed', tone: 'neutral' },
  removed: { label: 'Removed', tone: 'muted' },
};

export const RUN_STATUS_META: Record<CommandRunStatus, { label: string; tone: ChipTone }> = {
  running: { label: 'Running', tone: 'success' },
  passed: { label: 'Passed', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'muted' },
  timed_out: { label: 'Timed out', tone: 'danger' },
  interrupted: { label: 'Interrupted', tone: 'warning' },
};

/** "a1b2c3d": the short form of a commit SHA for display. */
export function shortSha(sha: string | null): string | null {
  return sha ? sha.slice(0, 7) : null;
}

/**
 * Whether the agent can request a command now, and if not, what must happen first. The server
 * computed the eligibility; this only words it.
 */
export function eligibilityText(
  name: string,
  eligibility: CommandEligibility | undefined
): { ready: boolean; text: string } {
  if (!eligibility) return { ready: false, text: 'Status unknown' };
  if (eligibility.ok) {
    const sha = shortSha(eligibility.commitSha);
    return { ready: true, text: sha ? `Ready on ${sha}` : 'Ready' };
  }
  if (eligibility.blockedBy === name) return { ready: false, text: 'Not available' };
  return { ready: false, text: `Locked until ${eligibility.blockedBy} passes` };
}

/** Whether the chat has anything about approved commands worth a tool in the rail. */
export function hasApprovedCommandsContent(view: ApprovedCommandsView | undefined): boolean {
  return !!view && (!!view.active || !!view.pending || view.runs.length > 0);
}

/** A pending revision this viewer must decide: the rail and the panel mark it as waiting on you. */
export function awaitsViewerDecision(view: ApprovedCommandsView | undefined): boolean {
  return !!view?.pending && view.canDecide;
}
