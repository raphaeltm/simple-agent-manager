import { type ApprovedCommandsAction, approvedCommandsSchema } from '@simple-agent-manager/shared';
import * as v from 'valibot';

import type { Env } from '../../env';
import { getCredentialEncryptionKey } from '../../lib/secrets';
import { ulid } from '../../lib/ulid';
import { errors } from '../../middleware/error';
import { encrypt } from '../encryption';
import { announceAgentAsk } from '../inbox/agent-asks';
import {
  type CommandCaller,
  GRANT_AUTHORITY_SNAPSHOT_SQL,
  membership,
  requireOwner,
} from './identity';
import { chain, commandLimits, commands, revision } from './models';
import { notifyCommand } from './notices';

const OWNER_SQL = `EXISTS (SELECT 1 FROM projects p JOIN project_members m ON m.project_id = p.id AND m.user_id = p.user_id JOIN users u ON u.id = m.user_id
 WHERE p.id = approved_command_revisions.project_id AND p.user_id = ? AND m.role = 'owner' AND m.status = 'active' AND u.status = 'active')`;
export async function proposeRevision(env: Env, caller: CommandCaller, raw: unknown) {
  const parsed = v.safeParse(approvedCommandsSchema, raw);
  if (!parsed.success)
    throw errors.badRequest(
      'Invalid command definitions. Use unique names, supported fields and acyclic prerequisites'
    );
  const limits = await commandLimits(env);
  const defs = parsed.output;
  if (new TextEncoder().encode(JSON.stringify(defs)).byteLength > limits.requestBytes)
    throw errors.badRequest('Command definitions exceed the configured size limit');
  if (defs.some((def) => def.timeoutMs > limits.timeoutMs))
    throw errors.badRequest('Command timeout exceeds the configured execution limit');
  const m = await membership(env, caller.projectId, caller.userId);
  const db = env.DATABASE;
  await db
    .prepare('INSERT OR IGNORE INTO approved_command_chains(project_id, session_id) VALUES (?, ?)')
    .bind(caller.projectId, caller.sessionId)
    .run();
  const c = await chain(env, caller.projectId, caller.sessionId);
  if (!c) throw errors.conflict('Command chain changed');
  const id = ulid();
  const now = new Date().toISOString();
  const links = JSON.stringify([{ kind: 'command_revision', id, label: 'Review commands' }]);
  const title = 'Review commands for this chat';
  const body =
    'Review the commands below or open Commands in the chat. A command can do anything the workspace and its key allow. If a command needs a key, enter it in the approval form, never in a reply.';
  const writes = await db.batch([
    db
      .prepare(
        `INSERT INTO approved_command_revisions (id, project_id, session_id, agent, identity, proposer_user_id, task_id, commands_json, status, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ? WHERE EXISTS (SELECT 1 FROM approved_command_chains WHERE project_id = ? AND session_id = ? AND version = ?)`
      )
      .bind(
        id,
        caller.projectId,
        caller.sessionId,
        caller.agent,
        caller.identity,
        caller.userId,
        caller.taskId,
        JSON.stringify(defs),
        now,
        caller.projectId,
        caller.sessionId,
        c.version
      ),
    db
      .prepare(
        `UPDATE approved_command_revisions SET status = 'superseded', decided_at = ? WHERE id = ? AND status = 'pending'
      AND EXISTS (SELECT 1 FROM approved_command_revisions WHERE id = ?)`
      )
      .bind(now, c.pending_revision_id, id),
    db
      .prepare(
        `UPDATE asks SET status = 'archived', resolved_at = ?, notified_at = ?, updated_at = ? WHERE id = ? AND project_id = ? AND status = 'open'
      AND EXISTS (SELECT 1 FROM approved_command_revisions WHERE id = ?)`
      )
      .bind(Date.now(), Date.now(), Date.now(), c.pending_revision_id, caller.projectId, id),
    db
      .prepare(
        `INSERT INTO asks(id, project_id, assignee_kind, assignee_user_id, kind, title, body_md, links_json, source_session_id, source_task_id, dedupe_key, status, created_at, updated_at)
      SELECT ?, ?, 'user', ?, 'review', ?, ?, ?, ?, ?, ?, 'open', ?, ? WHERE EXISTS (SELECT 1 FROM approved_command_revisions WHERE id = ?)`
      )
      .bind(
        id,
        caller.projectId,
        m.owner,
        title,
        body,
        links,
        caller.sessionId,
        caller.taskId || null,
        `command_revision:${id}`,
        Date.now(),
        Date.now(),
        id
      ),
    db
      .prepare(
        `UPDATE approved_command_chains SET pending_revision_id = ?, version = version + 1 WHERE project_id = ? AND session_id = ? AND version = ?
      AND EXISTS (SELECT 1 FROM approved_command_revisions WHERE id = ?)`
      )
      .bind(id, caller.projectId, caller.sessionId, c.version, id),
  ]);
  if (writes[0]?.meta.changes !== 1)
    throw errors.conflict('A revision changed concurrently; read commands and propose again');
  await announceAgentAsk(env, {
    projectId: caller.projectId,
    sessionId: caller.sessionId,
    taskId: caller.taskId,
    askId: id,
    userId: m.owner,
    kind: 'review',
    blocking: false,
    title,
    body,
    options: [],
    category: null,
    createdAt: Date.now(),
    expiresAt: null,
  });
  return id;
}

export async function decideRevision(
  env: Env,
  project: string,
  session: string,
  user: string,
  action: Exclude<ApprovedCommandsAction, { action: 'cancel' }>
) {
  await requireOwner(env, project, user);
  const row = await revision(env, project, session, action.revisionId);
  if (!row) throw errors.notFound('Command revision');
  const c = await chain(env, project, session);
  const revoke = action.action === 'revoke';
  if (
    !c ||
    (revoke
      ? c.active_revision_id !== row.id || row.status !== 'approved'
      : c.pending_revision_id !== row.id || row.status !== 'pending')
  )
    throw errors.conflict('This revision is no longer awaiting this decision');
  const db = env.DATABASE;
  if (action.action === 'approve') {
    const { secretBytes } = await commandLimits(env);
    const names = new Set(commands(row).flatMap((d) => (d.secretName ? [d.secretName] : [])));
    if (
      Object.keys(action.secrets).some((n) => !names.has(n)) ||
      [...names].some((n) => !Object.hasOwn(action.secrets, n))
    )
      throw errors.badRequest('Supply exactly the secret names in this revision');
    // A page opened before SAM returned this output still says that it is discarded.
    if (names.size > 0 && !action.outputReturned)
      throw errors.conflict(
        'What happens to command output has changed. Reload this page and review these commands again.'
      );
    for (const name of names) {
      const value = action.secrets[name];
      if (!value || value.includes('\0') || new TextEncoder().encode(value).length > secretBytes)
        throw errors.badRequest('Invalid command secret value');
    }
  }
  // Use one unique decision token as the predicate for every statement in this batch.
  // A losing decision must not run the remaining writes against the winner's state.
  const decision = ulid();
  const status = action.action === 'approve' ? 'approved' : revoke ? 'revoked' : 'declined';
  const approvalAssignments =
    action.action === 'approve'
      ? `, approved_at = ?, approved_by_user_id = ?, authority_json = (${GRANT_AUTHORITY_SNAPSHOT_SQL})`
      : '';
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE approved_command_revisions SET status = ?, notified_at = NULL, notice_after = NULL, reviewer_user_id = ?, decision_id = ?, decided_at = ?${approvalAssignments}
    WHERE id = ? AND project_id = ? AND session_id = ? AND status = ? AND ${OWNER_SQL}
    ${action.action === 'approve' ? `AND (${GRANT_AUTHORITY_SNAPSHOT_SQL}) IS NOT NULL` : ''}
    AND EXISTS (SELECT 1 FROM approved_command_chains c WHERE c.project_id = ? AND c.session_id = ? AND c.version = ? AND ${revoke ? 'c.active_revision_id' : 'c.pending_revision_id'} = ?)`
      )
      .bind(
        status,
        user,
        decision,
        new Date().toISOString(),
        ...(action.action === 'approve' ? [new Date().toISOString(), user] : []),
        row.id,
        project,
        session,
        revoke ? 'approved' : 'pending',
        user,
        project,
        session,
        c.version,
        row.id
      ),
  ];
  const won = `EXISTS (SELECT 1 FROM approved_command_revisions WHERE id = ? AND status = ? AND decision_id = ? AND reviewer_user_id = ?)`;
  const win = [row.id, status, decision, user];
  // Secret writes use the exact same winner token; construct only after encryption, then
  // the grant mutation and keys commit together. No plaintext enters metadata or generic assets.
  if (action.action === 'approve') {
    for (const name of new Set(
      commands(row).flatMap((d) => (d.secretName ? [d.secretName] : []))
    )) {
      const encrypted = await encrypt(action.secrets[name] ?? '', getCredentialEncryptionKey(env));
      statements.push(
        db
          .prepare(
            `INSERT INTO approved_command_secrets(revision_id,name,ciphertext,iv) SELECT ?,?,?,? WHERE ${won}`
          )
          .bind(row.id, name, encrypted.ciphertext, encrypted.iv, ...win)
      );
    }
    statements.push(
      db
        .prepare(
          `UPDATE approved_command_revisions SET status = 'superseded' WHERE id = ? AND status = 'approved' AND ${won}`
        )
        .bind(c.active_revision_id, ...win)
    );
  }
  if (action.action !== 'decline') {
    statements.push(
      db
        .prepare(
          `UPDATE approved_command_runs SET cancel_requested = 1, message = 'Cancellation requested; checking outcome' WHERE project_id = ? AND session_id = ? AND released = 0 AND ${won}`
        )
        .bind(project, session, ...win)
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE approved_command_chains SET ${revoke ? 'active_revision_id = NULL' : action.action === 'approve' ? 'active_revision_id = ?, pending_revision_id = NULL' : 'pending_revision_id = NULL'}, version = version + 1
    WHERE project_id = ? AND session_id = ? AND ${won}`
      )
      .bind(...(action.action === 'approve' ? [row.id] : []), project, session, ...win)
  );
  statements.push(
    db
      .prepare(
        `UPDATE asks SET status = 'archived', answer_json = NULL, resolved_by_user_id = ?, resolved_at = ?, notified_at = ?, updated_at = ?
    WHERE id = ? AND project_id = ? AND ${won}`
      )
      .bind(user, Date.now(), Date.now(), Date.now(), row.id, project, ...win)
  );
  const result = await db.batch(statements);
  if (result[0]?.meta.changes !== 1)
    throw errors.conflict('The revision or owner authority changed; reload commands');
  await notifyCommand(env, 'revision', row.id);
  return row;
}
