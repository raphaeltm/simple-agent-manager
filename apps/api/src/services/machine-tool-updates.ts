/**
 * Updating a tool of a machine's owner, such as Docker, from the machine's page.
 *
 * SAM passes on a name and nothing else. Which packages belong to it and how they are installed is
 * built into the program on the machine (`packages/vm-agent/internal/machine/host_tools.go`), which
 * refuses a name it does not have. The machine collects the request with its next token request, so it
 * needs no way in, and takes it once (`takeToolUpdate`).
 *
 * Only the person who added the machine can ask, with a second factor they used for this update: the
 * `confirmation` column is unique, so one proof starts one update.
 */
import {
  type MachineTool,
  type MachineToolUpdate,
  type MachineToolUpdateStatus,
  UPDATABLE_MACHINE_TOOLS,
  type UpdatableMachineTool,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import { errors } from '../middleware/error';
import { stepUpRequiredError } from '../middleware/two-factor';
import { resolveAdminSetting } from './admin-settings-resolution';
import { liveMachineSql } from './capacity-pool-precedence';
import { machineSetting } from './machine-enrollment';

/**
 * A machine that began and stays silent for this long was switched off or lost its data. It is far
 * longer than an update takes: the machine gives its preparations 15 minutes.
 */
const LOST_AFTER_MS = 2 * 60 * 60_000;

/**
 * The oldest major version that its makers still look after, December 2026: Docker and macOS by
 * endoflife.date, Xcode by what Apple's App Store accepts.
 */
const OLDEST_SUPPORTED_MAJOR: Record<string, number> = { docker: 29, macos: 15, xcode: 26 };

const VersionSchema = v.pipe(
  v.string(),
  v.maxLength(64),
  v.regex(/^[0-9A-Za-z][0-9A-Za-z.+~_-]*$/)
);
const ToolsSchema = v.pipe(
  v.array(
    v.object({
      id: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,31}$/)),
      version: VersionSchema,
      latest: v.optional(VersionSchema),
      source: v.optional(v.picklist(['docker', 'distribution'])),
      canUpdate: v.boolean(),
    })
  ),
  v.maxLength(20)
);

/** What a machine says about how an update ended. */
export const ToolUpdateResultSchema = v.object({
  status: v.picklist(['succeeded', 'current', 'failed']),
  problem: v.optional(v.pipe(v.string(), v.regex(/^[a-z_]{1,40}$/))),
  packages: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.regex(/^[0-9A-Za-z][0-9A-Za-z.+:_-]{0,99}$/))),
      v.maxLength(10)
    )
  ),
  fromVersion: v.optional(VersionSchema),
  toVersion: v.optional(VersionSchema),
});
export type ToolUpdateResult = v.InferOutput<typeof ToolUpdateResultSchema>;

function isUpdatable(tool: string): tool is UpdatableMachineTool {
  return (UPDATABLE_MACHINE_TOOLS as readonly string[]).includes(tool);
}

/** The tools a machine named, or null when it has not, or when the stored value is unreadable. */
export function readMachineTools(toolsJson: string | null): MachineTool[] | null {
  if (!toolsJson) return null;
  let stored: unknown;
  try {
    stored = JSON.parse(toolsJson);
  } catch {
    return null;
  }
  const parsed = v.safeParse(ToolsSchema, stored);
  if (!parsed.success) return null;
  return parsed.output.map(({ source, latest, ...tool }) => ({
    ...tool,
    latest: latest ?? null,
    canUpdate: tool.canUpdate && isUpdatable(tool.id),
    // Debian and Ubuntu repair the version they ship themselves, whatever its number.
    old:
      source !== 'distribution' &&
      Number.parseInt(tool.version, 10) < (OLDEST_SUPPORTED_MAJOR[tool.id] ?? 0),
  }));
}

/** Keep what a machine says about its tools. An odd report changes nothing. */
export async function recordMachineTools(env: Env, nodeId: string, report: unknown): Promise<void> {
  if (report === undefined) return;
  const parsed = v.safeParse(ToolsSchema, report);
  if (!parsed.success) {
    log.warn('machine_tools.report_refused', { nodeId, issue: parsed.issues[0].message });
    return;
  }
  const tools = JSON.stringify(parsed.output);
  await env.DATABASE.prepare(
    `UPDATE machine_enrollments SET tools_json = ?1 WHERE node_id = ?2 AND tools_json IS NOT ?1`
  )
    .bind(tools, nodeId)
    .run();
}

export async function toolUpdatesEnabled(env: Env): Promise<boolean> {
  return (await resolveAdminSetting(env, 'machines.toolUpdatesEnabled')) === true;
}

/** Ask a machine for an update. The caller has checked the person and their second factor. */
export async function requestToolUpdate(
  env: Env,
  input: {
    userId: string;
    nodeId: string;
    tool: UpdatableMachineTool;
    proof: { sessionId: string; provedAtMs: number };
  }
): Promise<{ id: string; machineName: string }> {
  if (!(await toolUpdatesEnabled(env))) {
    throw errors.forbidden('Updating tools is turned off on this SAM installation');
  }
  const machine = await env.DATABASE.prepare(
    `SELECT n.name, e.tools_json AS toolsJson
       FROM nodes n JOIN machine_enrollments e ON e.node_id = n.id AND e.user_id = n.user_id
      WHERE n.id = ? AND n.user_id = ? AND ${liveMachineSql('n')}`
  )
    .bind(input.nodeId, input.userId)
    .first<{ name: string; toolsJson: string | null }>();
  if (!machine) throw errors.notFound('Machine');
  const tool = readMachineTools(machine.toolsJson)?.find((entry) => entry.id === input.tool);
  if (!tool?.canUpdate) {
    throw errors.conflict('SAM cannot update this tool on this machine. Update it there yourself.');
  }

  const id = ulid();
  const now = Date.now();
  const minutes = await machineSetting(env, 'machines.toolUpdateRequestMinutes');
  const confirmation = `${input.proof.sessionId}:${input.proof.provedAtMs}`;
  const [, inserted] = await env.DATABASE.batch([
    closeStaleStatement(env, input.nodeId, now),
    // Both conditions are unique indexes: one open update per machine, one update per confirmation.
    env.DATABASE.prepare(
      `INSERT INTO machine_tool_updates
         (id, user_id, node_id, machine_name, tool, status, confirmation, from_version, requested_at, expires_at)
       SELECT ?, n.user_id, n.id, n.name, ?, 'requested', ?, ?, ?, ?
         FROM nodes n WHERE n.id = ? AND n.user_id = ? AND ${liveMachineSql('n')}
       ON CONFLICT DO NOTHING`
    ).bind(
      id,
      input.tool,
      confirmation,
      tool.version,
      new Date(now).toISOString(),
      new Date(now + minutes * 60_000).toISOString(),
      input.nodeId,
      input.userId
    ),
  ]);
  if (!inserted?.meta.changes) {
    const used = await env.DATABASE.prepare(
      `SELECT 1 FROM machine_tool_updates WHERE confirmation = ?`
    )
      .bind(confirmation)
      .first();
    if (used) throw stepUpRequiredError();
    throw errors.conflict('An update already runs on this machine, or waits for it.');
  }
  log.info('machine_tools.update_requested', { ...idsOf(input), updateId: id, tool: input.tool });
  return { id, machineName: machine.name };
}

const idsOf = ({ nodeId, userId }: { nodeId: string; userId: string }) => ({ nodeId, userId });

function closeStaleStatement(env: Env, nodeId: string, now: number): D1PreparedStatement {
  return env.DATABASE.prepare(
    `UPDATE machine_tool_updates
        SET status = CASE status WHEN 'requested' THEN 'expired' ELSE 'lost' END, finished_at = ?1
      WHERE node_id = ?2 AND ((status = 'requested' AND expires_at <= ?1)
         OR (status = 'running' AND started_at <= ?3))`
  ).bind(new Date(now).toISOString(), nodeId, new Date(now - LOST_AFTER_MS).toISOString());
}

/** The update that waits for this machine, for its next token answer. */
export async function waitingToolUpdate(
  env: Env,
  nodeId: string
): Promise<{ id: string; tool: string } | null> {
  const waiting = await env.DATABASE.prepare(
    `SELECT id, tool FROM machine_tool_updates
      WHERE node_id = ? AND status = 'requested' AND expires_at > ?`
  )
    .bind(nodeId, new Date().toISOString())
    .first<{ id: string; tool: string }>();
  return waiting && (await toolUpdatesEnabled(env)) ? waiting : null;
}

/** The machine takes an update. Only the first call for a request that still counts succeeds. */
export async function takeToolUpdate(env: Env, nodeId: string, id: string): Promise<void> {
  if (!(await toolUpdatesEnabled(env))) throw errors.conflict('Updating tools is turned off');
  const now = new Date().toISOString();
  const taken = await env.DATABASE.prepare(
    `UPDATE machine_tool_updates SET status = 'running', started_at = ?1
      WHERE id = ?2 AND node_id = ?3 AND status = 'requested' AND expires_at > ?1`
  )
    .bind(now, id, nodeId)
    .run();
  if (!taken.meta.changes) throw errors.conflict('This update is over or was taken already');
  log.info('machine_tools.update_taken', { nodeId, updateId: id });
}

/**
 * The machine says how an update ended. It repeats this until it has an answer. A failure may arrive
 * for one that never began here: the machine lost the answer when it wanted to take it.
 */
export async function finishToolUpdate(
  env: Env,
  nodeId: string,
  id: string,
  result: ToolUpdateResult
): Promise<void> {
  const finished = await env.DATABASE.prepare(
    `UPDATE machine_tool_updates
        SET status = ?1, problem = ?2, packages_json = ?3, from_version = COALESCE(?4, from_version),
            to_version = ?5, finished_at = ?6
      WHERE id = ?7 AND node_id = ?8
        AND (status IN ('running', 'lost') OR (status = 'requested' AND ?1 = 'failed'))`
  )
    .bind(
      result.status,
      result.problem ?? null,
      result.packages?.length ? JSON.stringify(result.packages) : null,
      result.fromVersion ?? null,
      result.toVersion ?? null,
      new Date().toISOString(),
      id,
      nodeId
    )
    .run();
  if (!finished.meta.changes) {
    const known = await env.DATABASE.prepare(
      `SELECT status FROM machine_tool_updates WHERE id = ? AND node_id = ?`
    )
      .bind(id, nodeId)
      .first<{ status: string }>();
    if (known?.status !== result.status) throw errors.conflict('This update does not run');
    return;
  }
  log.info('machine_tools.update_finished', {
    nodeId,
    updateId: id,
    status: result.status,
    problem: result.problem ?? null,
  });
}

interface UpdateRow {
  id: string;
  nodeId: string;
  tool: string;
  status: MachineToolUpdateStatus;
  fromVersion: string | null;
  toVersion: string | null;
  problem: string | null;
  packagesJson: string | null;
  requestedAt: string;
  expiresAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** The last update of each of this person's machines, by machine. */
export async function lastToolUpdates(
  env: Env,
  userId: string
): Promise<Map<string, MachineToolUpdate>> {
  const { results } = await env.DATABASE.prepare(
    `SELECT u.id, u.node_id AS nodeId, u.tool, u.status, u.from_version AS fromVersion,
            u.to_version AS toVersion, u.problem, u.packages_json AS packagesJson,
            u.requested_at AS requestedAt, u.expires_at AS expiresAt, u.started_at AS startedAt,
            u.finished_at AS finishedAt
       FROM nodes n JOIN machine_tool_updates u ON u.id = (
              SELECT l.id FROM machine_tool_updates l
               WHERE l.node_id = n.id ORDER BY l.requested_at DESC, l.id DESC LIMIT 1)
      WHERE n.user_id = ? AND ${liveMachineSql('n')}`
  )
    .bind(userId)
    .all<UpdateRow>();
  const now = Date.now();
  return new Map(
    results.map(({ nodeId, packagesJson, expiresAt, startedAt, ...row }) => [
      nodeId,
      {
        ...row,
        status: currentStatus({ status: row.status, expiresAt, startedAt }, now),
        packages: readPackages(packagesJson),
      },
    ])
  );
}

/** Nothing closes a silent update before the next one, so its age is read with it. */
function currentStatus(
  row: Pick<UpdateRow, 'status' | 'expiresAt' | 'startedAt'>,
  now: number
): MachineToolUpdateStatus {
  if (row.status === 'requested' && Date.parse(row.expiresAt) <= now) return 'expired';
  if (row.status === 'running' && Date.parse(row.startedAt ?? '') <= now - LOST_AFTER_MS) {
    return 'lost';
  }
  return row.status;
}

function readPackages(packagesJson: string | null): string[] {
  if (!packagesJson) return [];
  try {
    const parsed = v.safeParse(v.array(v.string()), JSON.parse(packagesJson));
    return parsed.success ? parsed.output : [];
  } catch {
    return [];
  }
}
