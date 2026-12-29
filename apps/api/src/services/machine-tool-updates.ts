/**
 * Updating a tool of a machine's owner, such as Docker, from the machine's page. Switching the Docker of
 * a Mac on or off is the same kind of request, with a name of its own.
 *
 * SAM passes on a name and nothing else. Which packages belong to it and how they are installed is
 * built into the program on the machine (`packages/vm-agent/internal/machine/host_tools.go`), which
 * refuses a name it does not have. The machine collects the request with its next token request, so it
 * needs no way in, and takes it once (`takeToolUpdate`).
 *
 * Only the person who added the machine can ask, with a second factor they used moments ago. The
 * `confirmation` column is unique, so one proof starts one update. A factor or recovery code that is
 * new confirms none (`machines.toolUpdateFactorHours`): whoever got into an account could add their
 * own. The request ends with the session that made it and with such a change, so signing out, a reset
 * or a changed factor takes it back.
 */
import {
  type MachineSignature,
  type MachinesResponse,
  type MachineTool,
  type MachineToolAction,
  type MachineToolUpdate,
  type MachineToolUpdateStatus,
  UPDATABLE_MACHINE_TOOLS,
  type UpdatableMachineTool,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import { AppError, errors } from '../middleware/error';
import { stepUpRequiredError } from '../middleware/two-factor';
import { resolveAdminSetting, resolveAdminSettingDetailsMany } from './admin-settings-resolution';
import { liveMachineSql } from './capacity-pool-precedence';
import { machineSetting } from './machine-enrollment';
import { assertMayAskLockedMachine, MachineSignatureSchema, readMachineLock } from './machine-lock';
import { SECOND_FACTOR_TOO_NEW } from './two-factor/session-state';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * The oldest major version that its makers still look after, December 2026: Docker and macOS by
 * endoflife.date, Xcode by what Apple's App Store accepts. A fact about those programs, like the
 * list of models, so it changes with a release and is not a setting.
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
      switch: v.optional(v.picklist(['on', 'off'])),
      checkStatus: v.optional(v.picklist(['unknown', 'current', 'available', 'failed'])),
      fileVault: v.optional(v.picklist(['on', 'off', 'unknown'])),
      osUpdates: v.optional(
        v.pipe(
          v.array(
            v.object({
              version: VersionSchema,
              restartRequired: v.optional(v.boolean()),
              sizeKB: v.optional(
                v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER))
              ),
            })
          ),
          v.maxLength(20)
        )
      ),
      minimumOS: v.optional(VersionSchema),
      selection: v.optional(v.picklist(['xcode', 'command_line_tools', 'unknown'])),
    })
  ),
  v.maxLength(20)
);

/** What a machine says about how an update ended. */
export const ToolUpdateResultSchema = v.object({
  /** The versions it has now, so that the page does not show the old ones beside the result. */
  tools: v.optional(v.unknown()),
  /** And its lock, whose nonce is used up by then. */
  lock: v.optional(v.unknown()),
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
export type ToolUpdateResult = Omit<v.InferOutput<typeof ToolUpdateResultSchema>, 'tools' | 'lock'>;

function isUpdatable(tool: string): tool is UpdatableMachineTool {
  return (UPDATABLE_MACHINE_TOOLS as readonly string[]).includes(tool);
}

/** The tool that an action is about, if the machine can do that now. */
function toolFor(tools: MachineTool[] | null, action: MachineToolAction): MachineTool | undefined {
  return tools?.find(({ id, canUpdate, switch: state }) =>
    state ? action === `${id}-${state === 'on' ? 'off' : 'on'}` : canUpdate && action === id
  );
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

/**
 * Keep what a machine says about its tools. An odd report changes nothing, and neither does the same
 * one again: a machine sends it with every token request, so that costs no write.
 */
export async function recordMachineTools(
  env: Env,
  machine: { nodeId: string; tools: string | null },
  report: unknown
): Promise<void> {
  if (report === undefined) return;
  const { nodeId } = machine;
  const parsed = v.safeParse(ToolsSchema, report);
  if (!parsed.success) {
    log.warn('machine_tools.report_refused', { nodeId, issue: parsed.issues[0].message });
    return;
  }
  const tools = JSON.stringify(parsed.output);
  if (tools === machine.tools) return;
  await env.DATABASE.prepare(`UPDATE machine_enrollments SET tools_json = ? WHERE node_id = ?`)
    .bind(tools, nodeId)
    .run();
}

export async function toolUpdatesEnabled(env: Env): Promise<boolean> {
  return (await resolveAdminSetting(env, 'machines.toolUpdatesEnabled')) === true;
}

/** What this person's updates depend on, besides the machine. */
export async function toolUpdateTerms(
  env: Env,
  userId: string
): Promise<MachinesResponse['toolUpdates']> {
  const [enabled, waitHours, user] = await Promise.all([
    toolUpdatesEnabled(env),
    machineSetting(env, 'machines.toolUpdateFactorHours'),
    env.DATABASE.prepare(
      `SELECT two_factor_enabled AS secondFactor, two_factor_changed_at AS changedAt
         FROM users WHERE id = ?`
    )
      .bind(userId)
      .first<{ secondFactor: number; changedAt: number | null }>(),
  ]);
  const until = (user?.changedAt ?? 0) + waitHours * HOUR_MS;
  return {
    enabled,
    secondFactor: user?.secondFactor === 1,
    waitHours,
    waitUntil: until > Date.now() ? new Date(until).toISOString() : null,
  };
}

/** Ask a machine for an update. The caller has checked the person and their second factor. */
export async function requestToolUpdate(
  env: Env,
  input: {
    userId: string;
    nodeId: string;
    tool: MachineToolAction;
    proof: { sessionId: string; provedAtMs: number };
    signature?: MachineSignature;
  }
): Promise<{ id: string; machineName: string }> {
  if (!(await toolUpdatesEnabled(env))) {
    throw errors.forbidden('Updating tools is turned off on this SAM installation');
  }
  const machine = await env.DATABASE.prepare(
    `SELECT n.name, e.tools_json AS toolsJson, e.lock_json AS lockJson
       FROM nodes n JOIN machine_enrollments e ON e.node_id = n.id AND e.user_id = n.user_id
      WHERE n.id = ? AND n.user_id = ? AND ${liveMachineSql('n')}`
  )
    .bind(input.nodeId, input.userId)
    .first<{ name: string; toolsJson: string | null; lockJson: string | null }>();
  if (!machine) throw errors.notFound('Machine');
  const tool = toolFor(readMachineTools(machine.toolsJson), input.tool);
  if (!tool) {
    throw errors.conflict(
      input.tool === 'docker'
        ? 'SAM cannot update this tool on this machine. Update it there yourself.'
        : 'This machine cannot do that now. Docker may have been switched already: reload this page.'
    );
  }
  assertMayAskLockedMachine(readMachineLock(machine.lockJson), input.signature !== undefined);

  const id = ulid();
  const now = Date.now();
  const [minutes, factorHours, lostMinutes] = await Promise.all([
    machineSetting(env, 'machines.toolUpdateRequestMinutes'),
    machineSetting(env, 'machines.toolUpdateFactorHours'),
    machineSetting(env, 'machines.toolUpdateLostMinutes'),
  ]);
  const confirmation = `${input.proof.sessionId}:${input.proof.provedAtMs}`;
  const [, inserted] = await env.DATABASE.batch([
    closeStaleStatement(env, input.nodeId, now, now - lostMinutes * MINUTE_MS),
    // Both conditions are unique indexes: one open update per machine, one update per confirmation.
    env.DATABASE.prepare(
      `INSERT INTO machine_tool_updates
         (id, user_id, node_id, machine_name, tool, status, confirmation, signature_json, from_version, requested_at, expires_at)
       SELECT ?, n.user_id, n.id, n.name, ?, 'requested', ?, ?, ?, ?, ?
         FROM nodes n JOIN users u ON u.id = n.user_id
        WHERE n.id = ? AND n.user_id = ? AND ${liveMachineSql('n')}
          AND COALESCE(u.two_factor_changed_at, 0) <= ?
       ON CONFLICT DO NOTHING`
    ).bind(
      id,
      input.tool,
      confirmation,
      input.signature ? JSON.stringify(input.signature) : null,
      tool.switch ? null : tool.version,
      new Date(now).toISOString(),
      new Date(now + minutes * MINUTE_MS).toISOString(),
      input.nodeId,
      input.userId,
      now - factorHours * HOUR_MS
    ),
  ]);
  if (!inserted?.meta.changes) {
    const { waitUntil } = await toolUpdateTerms(env, input.userId);
    if (waitUntil) {
      log.warn('machine_tools.update_refused_new_factor', { ...idsOf(input), waitUntil });
      throw tooNewError(Date.parse(waitUntil) - now);
    }
    const used = await env.DATABASE.prepare(
      `SELECT 1 FROM machine_tool_updates WHERE confirmation = ?`
    )
      .bind(confirmation)
      .first();
    if (used) throw stepUpRequiredError();
    throw errors.conflict('This machine already works on an earlier request, or it waits for it.');
  }
  log.info('machine_tools.update_requested', { ...idsOf(input), updateId: id, tool: input.tool });
  return { id, machineName: machine.name };
}

function tooNewError(waitMs: number): AppError {
  const hours = Math.ceil(waitMs / HOUR_MS);
  return new AppError(
    403,
    SECOND_FACTOR_TOO_NEW,
    `Your two-factor authentication changed a short time ago. To protect your machines, updates from here work again in ${hours === 1 ? 'an hour' : `${hours} hours`}.`
  );
}

const idsOf = ({ nodeId, userId }: { nodeId: string; userId: string }) => ({ nodeId, userId });

function closeStaleStatement(
  env: Env,
  nodeId: string,
  now: number,
  lostBefore: number
): D1PreparedStatement {
  return env.DATABASE.prepare(
    `UPDATE machine_tool_updates
        SET status = CASE status WHEN 'requested' THEN 'expired' ELSE 'lost' END, finished_at = ?1
      WHERE node_id = ?2 AND ((status = 'requested' AND expires_at <= ?1)
         OR (status = 'running' AND started_at <= ?3))`
  ).bind(new Date(now).toISOString(), nodeId, new Date(lostBefore).toISOString());
}

/** The update that waits for this machine, for its next token answer. */
export async function waitingToolUpdate(
  env: Env,
  nodeId: string
): Promise<{ id: string; tool: string; signature?: MachineSignature } | null> {
  // The condition of the unique index, so there is one row at most.
  const open = await env.DATABASE.prepare(
    `SELECT id, tool, status, signature_json AS signatureJson, expires_at AS expiresAt
       FROM machine_tool_updates
      WHERE node_id = ? AND status IN ('requested', 'running')`
  )
    .bind(nodeId)
    .first<{
      id: string;
      tool: string;
      status: string;
      signatureJson: string | null;
      expiresAt: string;
    }>();
  if (open?.status !== 'requested' || Date.parse(open.expiresAt) <= Date.now()) return null;
  if (await toolUpdatesEnabled(env)) {
    const { id, tool, signatureJson } = open;
    return signatureJson
      ? { id, tool, signature: v.parse(MachineSignatureSchema, JSON.parse(signatureJson)) }
      : { id, tool };
  }
  // Turned off since then: it must not run when updates are turned on again.
  await endOpenToolUpdates(env, nodeId);
  return null;
}

/** For a machine that is removed or may not update any more: nothing would end these otherwise. */
export async function endOpenToolUpdates(env: Env, nodeId: string): Promise<void> {
  await env.DATABASE.prepare(
    `UPDATE machine_tool_updates
        SET status = CASE status WHEN 'requested' THEN 'expired' ELSE 'lost' END, finished_at = ?
      WHERE node_id = ? AND status IN ('requested', 'running')`
  )
    .bind(new Date().toISOString(), nodeId)
    .run();
}

/** The machine takes an update. Only the first call for a request that still counts succeeds. */
export async function takeToolUpdate(env: Env, nodeId: string, id: string): Promise<void> {
  // Not from the cache: an administrator who has just turned updates off relies on it here.
  const [enabled, factorHours] = await resolveAdminSettingDetailsMany(
    env,
    ['machines.toolUpdatesEnabled', 'machines.toolUpdateFactorHours'],
    { fresh: true }
  );
  const now = Date.now();
  if (enabled?.value !== true) {
    // It must not run when updates are turned on again.
    await env.DATABASE.prepare(
      `UPDATE machine_tool_updates SET status = 'expired', finished_at = ?
        WHERE id = ? AND node_id = ? AND status = 'requested'`
    )
      .bind(new Date(now).toISOString(), id, nodeId)
      .run();
    throw errors.conflict('Updating tools is turned off');
  }
  // `confirmation` begins with the session that asked. It is gone after signing out or a reset. The
  // wait after a change of a factor is far longer than a request lives, so it also ends the request.
  const taken = await env.DATABASE.prepare(
    `UPDATE machine_tool_updates SET status = 'running', started_at = ?1
      WHERE id = ?2 AND node_id = ?3 AND status = 'requested' AND expires_at > ?1
        AND EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.user_id = machine_tool_updates.user_id
            AND s.id = substr(confirmation, 1, instr(confirmation, ':') - 1)
            AND s.expires_at > ?4 AND COALESCE(u.two_factor_changed_at, 0) <= ?5)`
  )
    .bind(new Date(now).toISOString(), id, nodeId, now, now - Number(factorHours?.value) * HOUR_MS)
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

/**
 * The update that each of this person's machines has something to say about, by machine: the open one,
 * or else the one that ended last. An update counts as lost when the next one is asked for, at the same
 * moment. If that one runs out, the page goes back to the lost one, or to its result if that came.
 */
export async function lastToolUpdates(
  env: Env,
  userId: string
): Promise<Map<string, MachineToolUpdate>> {
  const now = Date.now();
  const { results } = await env.DATABASE.prepare(
    `SELECT u.id, u.node_id AS nodeId, u.tool, u.status, u.from_version AS fromVersion,
            u.to_version AS toVersion, u.problem, u.packages_json AS packagesJson,
            u.requested_at AS requestedAt, u.expires_at AS expiresAt, u.started_at AS startedAt,
            u.finished_at AS finishedAt
       FROM nodes n JOIN machine_tool_updates u ON u.id = (
              SELECT l.id FROM machine_tool_updates l
               WHERE l.node_id = n.id
               ORDER BY (l.status = 'running' OR (l.status = 'requested' AND l.expires_at > ?)) DESC,
                        COALESCE(l.finished_at, l.requested_at) DESC,
                        l.status = 'lost' DESC, l.id DESC LIMIT 1)
      WHERE n.user_id = ? AND ${liveMachineSql('n')}`
  )
    .bind(new Date(now).toISOString(), userId)
    .all<UpdateRow>();
  const lostMinutes = await machineSetting(env, 'machines.toolUpdateLostMinutes');
  const lostBefore = now - lostMinutes * MINUTE_MS;
  return new Map(
    results.map(({ nodeId, packagesJson, expiresAt, startedAt, ...row }) => [
      nodeId,
      {
        ...row,
        status: currentStatus({ status: row.status, expiresAt, startedAt }, now, lostBefore),
        packages: readPackages(packagesJson),
      },
    ])
  );
}

/** Nothing closes a silent update before the next one, so its age is read with it. */
function currentStatus(
  row: Pick<UpdateRow, 'status' | 'expiresAt' | 'startedAt'>,
  now: number,
  lostBefore: number
): MachineToolUpdateStatus {
  if (row.status === 'requested' && Date.parse(row.expiresAt) <= now) return 'expired';
  if (row.status === 'running' && Date.parse(row.startedAt ?? '') <= lostBefore) return 'lost';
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
