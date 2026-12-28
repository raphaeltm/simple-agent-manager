/**
 * The lock of a person's own machine: updates of a tool there also need a passkey that the machine
 * checks itself (`packages/vm-agent/internal/machine/lock.go`).
 *
 * SAM is only the messenger. It shows what the machine said about its lock, carries a new passkey from
 * the browser to the machine, and passes signatures on. It cannot add a passkey, because the browser
 * signs a new one with a code that only the machine's terminal shows and that never comes here. It
 * cannot turn the lock off either: that needs an administrator on the machine.
 */
import type { MachineLock, MachineLockAnswer } from '@simple-agent-manager/shared';
import * as v from 'valibot';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { AppError, errors } from '../middleware/error';
import { resolveAdminSetting } from './admin-settings-resolution';
import { liveMachineSql } from './capacity-pool-precedence';
import { sha256Hex } from './credential-limit-events/values';
import { machineSetting } from './machine-enrollment';

const base64url = (max: number) =>
  v.pipe(v.string(), v.minLength(1), v.maxLength(max), v.regex(/^[A-Za-z0-9_-]+$/));
const HexSchema = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
// WebAuthn allows 1023 bytes for the id of a passkey.
const PasskeyIdSchema = base64url(1400);
const PasskeyNameSchema = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64));

const LockSchema = v.object({
  state: v.picklist(['off', 'on', 'broken']),
  passkeys: v.optional(
    v.pipe(
      v.array(
        v.object({
          id: PasskeyIdSchema,
          name: v.pipe(v.string(), v.maxLength(64)),
          addedAt: v.pipe(v.string(), v.maxLength(40)),
        })
      ),
      v.maxLength(20)
    ),
    []
  ),
  nonce: v.optional(v.nullable(base64url(100)), null),
});

/** What a passkey signed. SAM looks at the form only; whether it counts, the machine decides. */
export const MachineSignatureSchema = v.object({
  passkeyId: PasskeyIdSchema,
  authenticatorData: base64url(4000),
  clientData: base64url(4000),
  signature: base64url(1400),
});

/** `setupId` is the set-up that this ends. Without one, as after `machine unlock`, it ends any. */
export const LockReportSchema = v.object({ lock: v.unknown(), setupId: v.optional(HexSchema) });
export const LockSetupSchema = v.object({ id: HexSchema, start: v.optional(v.boolean(), false) });
export const LockAnswerSchema = v.object({
  setupId: HexSchema,
  passkeyId: PasskeyIdSchema,
  publicKey: base64url(4000),
  algorithm: v.picklist([-7, -257]),
  name: PasskeyNameSchema,
  mac: HexSchema,
});

/** The lock as the machine described it, or null when it has not, or when that is unreadable. */
export function readMachineLock(lockJson: string | null): MachineLock | null {
  return readStored(LockSchema, lockJson);
}

/** One unreadable row must not hide the other machines of its owner. */
function readStored<T extends v.GenericSchema>(schema: T, json: string | null | undefined) {
  if (!json) return null;
  try {
    const parsed = v.safeParse(schema, JSON.parse(json));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}

/**
 * Keep what a machine says about its lock. An odd report changes nothing, nor does the same again.
 * Null is a machine with nothing to lock.
 */
export async function recordMachineLock(
  env: Env,
  machine: { nodeId: string; lock: string | null },
  report: unknown
): Promise<void> {
  if (report === undefined) return;
  const parsed = v.safeParse(v.nullable(LockSchema), report);
  if (!parsed.success) {
    log.warn('machine_lock.report_refused', {
      nodeId: machine.nodeId,
      issue: parsed.issues[0].message,
    });
    return;
  }
  const lock = parsed.output && JSON.stringify(parsed.output);
  if (lock === machine.lock) return;
  await env.DATABASE.prepare(`UPDATE machine_enrollments SET lock_json = ? WHERE node_id = ?`)
    .bind(lock, machine.nodeId)
    .run();
}

const SetupSchema = v.object({
  /** Its SHA-256. Only who has the code can know the id itself, and so answer. */
  idHash: HexSchema,
  expiresAt: v.string(),
  answer: v.optional(v.nullable(v.unknown()), null),
});

/** The set-up that waits for a passkey now, so that the page can tell a wrong code before it makes one. */
export function openLockSetup(setupJson: string | null): string | null {
  const setup = readStored(SetupSchema, setupJson);
  if (!setup || setup.answer !== null) return null;
  return Date.parse(setup.expiresAt) > Date.now() ? setup.idHash : null;
}

/**
 * `machine lock` runs on the machine. It starts with `start`, then asks for the person's passkey until
 * it is here. `id` comes from the code in its terminal, and does not give the code away.
 */
export async function machineLockSetup(
  env: Env,
  nodeId: string,
  { id, start }: v.InferOutput<typeof LockSetupSchema>
): Promise<{ expiresAt: string; answer: unknown }> {
  const idHash = await sha256Hex(id);
  if (start) {
    // Not `toolUpdatesEnabled`, whose module needs this one.
    if ((await resolveAdminSetting(env, 'machines.toolUpdatesEnabled')) !== true) {
      throw errors.forbidden(
        'Updating tools is turned off on this SAM installation, so there is nothing to lock'
      );
    }
    const minutes = await machineSetting(env, 'machines.joinCodeMinutes');
    const expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
    await env.DATABASE.prepare(
      `UPDATE machine_enrollments SET lock_setup_json = ? WHERE node_id = ?`
    )
      .bind(JSON.stringify({ idHash, expiresAt }), nodeId)
      .run();
    log.info('machine_lock.setup_started', { nodeId });
    return { expiresAt, answer: null };
  }
  const row = await env.DATABASE.prepare(
    `SELECT lock_setup_json AS setup FROM machine_enrollments WHERE node_id = ?`
  )
    .bind(nodeId)
    .first<{ setup: string | null }>();
  const setup = readStored(SetupSchema, row?.setup);
  if (setup?.idHash !== idHash) {
    throw errors.conflict('This set-up is over, or was started again');
  }
  if (Date.parse(setup.expiresAt) <= Date.now()) {
    throw new AppError(410, 'EXPIRED', 'The code ran out');
  }
  return { expiresAt: setup.expiresAt, answer: setup.answer };
}

/**
 * The machine says what its lock is now, after its owner changed it there. That ends the set-up that
 * did it, but not one that was started since.
 */
export async function finishLockSetup(
  env: Env,
  machine: { nodeId: string; lock: string | null },
  { lock, setupId }: v.InferOutput<typeof LockReportSchema>
): Promise<void> {
  await recordMachineLock(env, machine, lock);
  await env.DATABASE.prepare(
    `UPDATE machine_enrollments SET lock_setup_json = NULL
      WHERE node_id = ?1 AND lock_setup_json IS NOT NULL
        AND (?2 IS NULL OR json_extract(lock_setup_json, '$.idHash') = ?2)`
  )
    .bind(machine.nodeId, setupId ? await sha256Hex(setupId) : null)
    .run();
  log.info('machine_lock.changed', { nodeId: machine.nodeId });
}

/**
 * The person's new passkey, for their machine to collect. Only who has the code knows `setupId`: SAM
 * shows its hash. The first answer stays, a second one cannot replace it.
 */
export async function answerLockSetup(
  env: Env,
  input: { userId: string; nodeId: string; answer: MachineLockAnswer }
): Promise<void> {
  const { setupId, ...answer } = input.answer;
  const written = await env.DATABASE.prepare(
    `UPDATE machine_enrollments SET lock_setup_json = json_set(lock_setup_json, '$.answer', json(?1))
      WHERE node_id = ?2 AND user_id = ?3
        AND json_extract(lock_setup_json, '$.idHash') = ?4
        AND json_extract(lock_setup_json, '$.expiresAt') > ?5
        AND json_extract(lock_setup_json, '$.answer') IS NULL
        AND EXISTS (SELECT 1 FROM nodes n WHERE n.id = ?2 AND n.user_id = ?3 AND ${liveMachineSql('n')})`
  )
    .bind(
      JSON.stringify(answer),
      input.nodeId,
      input.userId,
      await sha256Hex(setupId),
      new Date().toISOString()
    )
    .run();
  if (!written.meta.changes) {
    throw errors.conflict(
      'This code is wrong, was used or ran out. Run the command on the machine again for a new one.'
    );
  }
  log.info('machine_lock.setup_answered', { nodeId: input.nodeId, userId: input.userId });
}

/** Refuse at once what the machine would refuse later. */
export function assertMayAskLockedMachine(lock: MachineLock | null, signed: boolean): void {
  if (lock?.state === 'broken') {
    throw errors.conflict(
      'The lock of this machine cannot be read, so it takes no updates. Remove the lock there, then set it up again.'
    );
  }
  if (lock?.state === 'on' && !signed) {
    throw errors.conflict(
      'This machine asks for its own passkey. Reload this page, then try again.'
    );
  }
}
