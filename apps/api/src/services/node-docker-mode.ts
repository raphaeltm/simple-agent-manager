/**
 * Which Docker daemon a rented machine runs workspaces on.
 *
 * The mode is chosen once, when a machine incarnation is created (`provisionNode`), recorded in
 * `nodes.docker_mode`, and passed to the machine in cloud-init. The machine's agent reports the
 * mode it actually runs, and any reason it cannot run it safely, on `/ready` and every heartbeat
 * (`docker_mode_applied`, `docker_mode_problem`).
 *
 * Condition the placement gate cares about: "this machine runs workspaces on the daemon it was
 * created for, with its protections in place". Signal: the agent's own report of the daemon it
 * set up and of any step that failed. They diverge only if the report is stale, which the
 * heartbeat freshness checks on every placement path already bound (rule 74).
 */
import type { Env } from '../env';
import { log } from '../lib/logger';
import { resolveAdminSetting } from './admin-settings-resolution';

/** The only recorded non-default mode. A NULL `docker_mode` is the root daemon. */
export const ROOTLESS_DOCKER_MODE = 'rootless';
/** What an agent reports for the root daemon. */
export const ROOT_DOCKER_MODE = 'root';

export type RecordedDockerMode = typeof ROOTLESS_DOCKER_MODE | null;

/** Longest problem text the control plane stores from an agent report. */
export const MAX_DOCKER_MODE_PROBLEM_LENGTH = 500;

/** Reads a stored `nodes.docker_mode`; anything but the one known mode is the root daemon. */
export function recordedDockerMode(stored: string | null | undefined): RecordedDockerMode {
  return stored === ROOTLESS_DOCKER_MODE ? ROOTLESS_DOCKER_MODE : null;
}

export interface NewNodeDockerModeInput {
  id: string;
  runtime: string | null;
  nodeClass: string | null;
  nodeRole: string | null;
}

/**
 * The Docker mode a NEW machine incarnation is created with. Only rented workspace machines take
 * the switch: own machines already run an unprivileged setup, Instant has no Docker host, and
 * deployment machines run the app deployment engine on the root daemon.
 */
export async function resolveNewNodeDockerMode(
  env: Env,
  node: NewNodeDockerModeInput
): Promise<RecordedDockerMode> {
  if (
    node.runtime !== 'vm' ||
    node.nodeClass !== 'managed' ||
    (node.nodeRole ?? 'workspace') !== 'workspace'
  ) {
    return null;
  }
  const rootless = (await resolveAdminSetting(env, 'vmWorkspaces.rootlessDocker')) === true;
  // Logged every time so a deployment can show which mode new machines get (rule 70).
  log.info('node_provisioning.docker_mode', {
    nodeId: node.id,
    dockerMode: rootless ? ROOTLESS_DOCKER_MODE : ROOT_DOCKER_MODE,
  });
  return rootless ? ROOTLESS_DOCKER_MODE : null;
}

export interface NodeDockerModeState {
  dockerMode: string | null | undefined;
  dockerModeApplied: string | null | undefined;
  dockerModeProblem: string | null | undefined;
}

/** SELECT columns, camel-cased, for placement readers that build a `NodeDockerModeState`. */
export const NODE_DOCKER_MODE_COLUMNS_SQL =
  'docker_mode AS dockerMode, docker_mode_applied AS dockerModeApplied, docker_mode_problem AS dockerModeProblem';

export type NodeDockerModeRefusal =
  | 'docker_mode_problem'
  | 'docker_mode_unreported'
  | 'docker_mode_diverged';

/**
 * Why a machine must get no new work because of its Docker mode, or null when it may.
 *
 * - A reported problem always refuses: the agent could not put a protection in place.
 * - A machine recorded rootless must report rootless. No report yet refuses too, so an agent
 *   that never set the mode up cannot be mistaken for one that did.
 * - A machine recorded with the root daemon may report nothing (agents from before this field)
 *   or 'root'; any other report means the machine is not what SAM thinks it is.
 *
 * Like an incompatible agent build, a refused machine keeps its running work and gets no new
 * work; this never tears anything down.
 */
export function nodeDockerModeRefusal(node: NodeDockerModeState): NodeDockerModeRefusal | null {
  if (node.dockerModeProblem) return 'docker_mode_problem';
  const applied = node.dockerModeApplied ?? null;
  if (node.dockerMode === ROOTLESS_DOCKER_MODE) {
    if (applied === null) return 'docker_mode_unreported';
    return applied === ROOTLESS_DOCKER_MODE ? null : 'docker_mode_diverged';
  }
  if (applied === null || applied === ROOT_DOCKER_MODE) return null;
  return 'docker_mode_diverged';
}

/** Human-readable text for a refusal, for API errors and decision logs. */
export function describeNodeDockerModeRefusal(refusal: NodeDockerModeRefusal): string {
  switch (refusal) {
    case 'docker_mode_problem':
      return 'Node reported a problem setting up its Docker daemon';
    case 'docker_mode_unreported':
      return 'Node has not reported which Docker daemon it runs';
    case 'docker_mode_diverged':
      return 'Node runs a different Docker daemon than it was created for';
  }
}

/** Longest Docker version string the control plane stores from an agent report. */
export const MAX_DOCKER_VERSION_LENGTH = 64;

export interface ReportedDockerMode {
  applied: string | null;
  problem: string | null;
  /** The Docker server version the agent's daemon reported, or null when it did not send one. */
  version: string | null;
}

/**
 * Reads the agent's report from a `/ready` or heartbeat payload. Absent fields (older agents)
 * read as null. Anything that is not a known mode reads as the literal value so the gate refuses
 * it as a divergence rather than ignoring it.
 */
export function readReportedDockerMode(payload: {
  dockerMode?: unknown;
  dockerModeProblem?: unknown;
  dockerVersion?: unknown;
}): ReportedDockerMode {
  const applied =
    typeof payload.dockerMode === 'string' && payload.dockerMode.trim()
      ? payload.dockerMode.trim().slice(0, 32)
      : null;
  const problem =
    typeof payload.dockerModeProblem === 'string' && payload.dockerModeProblem.trim()
      ? payload.dockerModeProblem.trim().slice(0, MAX_DOCKER_MODE_PROBLEM_LENGTH)
      : null;
  const version =
    typeof payload.dockerVersion === 'string' && payload.dockerVersion.trim()
      ? payload.dockerVersion.trim().slice(0, MAX_DOCKER_VERSION_LENGTH)
      : null;
  return { applied, problem, version };
}

/** The columns a `/ready` or heartbeat report writes back to the node row. */
export interface DockerModeReportUpdate {
  dockerModeApplied: string | null;
  dockerModeProblem: string | null;
  /**
   * Only present when the agent sent a non-empty version. The installed Docker version is fixed
   * for a machine's lifetime (an immutable rootless install), so a report that omits it (an older
   * agent, or a daemon momentarily unreadable) must leave the stored version untouched rather than
   * erase a known-good value (rule 73). Absent for the root daemon, which reports no version.
   */
  dockerVersion?: string;
}

/**
 * The columns a `/ready` or heartbeat report writes. An agent that sends no `dockerMode` (one
 * built before the field existed) leaves the stored report alone instead of clearing it (rule
 * 73); an agent that sends it always sends its whole report, so a missing problem clears one.
 * The Docker version is the exception: it is only ever written, never cleared (see
 * `DockerModeReportUpdate.dockerVersion`). A change in whether the node may take work is logged
 * with the reason (rule 74).
 */
export function dockerModeReportUpdate(
  nodeId: string,
  node: NodeDockerModeState,
  payload: { dockerMode?: unknown; dockerModeProblem?: unknown; dockerVersion?: unknown }
): DockerModeReportUpdate | Record<string, never> {
  if (payload.dockerMode === undefined) return {};
  const report = readReportedDockerMode(payload);
  const before = nodeDockerModeRefusal(node);
  const after = nodeDockerModeRefusal({
    dockerMode: node.dockerMode,
    dockerModeApplied: report.applied,
    dockerModeProblem: report.problem,
  });
  if (before !== after) {
    const fields = {
      nodeId,
      recorded: node.dockerMode ?? ROOT_DOCKER_MODE,
      applied: report.applied,
      problem: report.problem,
      refusal: after,
    };
    if (after) log.warn('node.docker_mode_refused', fields);
    else log.info('node.docker_mode_accepted', fields);
  }
  const update: DockerModeReportUpdate = {
    dockerModeApplied: report.applied,
    dockerModeProblem: report.problem,
  };
  if (report.version !== null) update.dockerVersion = report.version;
  return update;
}
