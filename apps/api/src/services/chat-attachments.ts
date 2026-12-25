/**
 * Files a person sent in a chat, kept so they can be opened again (inbox v2, decision D3).
 *
 * An upload is staged at `temp-uploads/{userId}/{uploadId}/{filename}` and the bucket deletes
 * that prefix after a day (`expire-temp-uploads`, `infra/resources/storage.ts`). Just before a
 * message that carries attachments is accepted, `keepChatAttachments` copies each one to
 * `chat-attachments/{projectId}/{sessionId}/{uploadId}`, which no bucket rule covers. Delivery to
 * the agent's workspace is unchanged and still reads the staged copy.
 *
 * The key is the authorization: the server builds it from the project and the chat the message
 * is sent in, and the read route builds it from the project and chat it authorized. So a caller
 * reaches only files sent in a chat they may read. Kept files go with the project
 * (`deleteProjectChatAttachments`); a chat is never deleted alone. A copy whose message is then
 * refused is listed by no message, so nothing links to it; it goes with the project too.
 *
 * A kept copy is written once and never replaced (`CREATE_ONLY`). It is the staged upload as it
 * was at that moment: until the uploader's upload link expires they can still replace the staged
 * object, and the workspace is sent the staged object, so the two are not pinned to one version.
 */
import type { TaskAttachment } from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { resolveD1BindingIdentity } from '../lib/d1-session';
import { log } from '../lib/logger';
import { buildAttachmentR2Key } from './attachment-upload';
import { deleteR2ObjectsUnderPrefix, type R2PrefixCleanupStats } from './r2-prefix-cleanup';

const KEPT_PREFIX = 'chat-attachments';

/**
 * Copies of one message's files that run at a time. Not a tunable: a Worker invocation may have
 * six connections waiting on a response, and each copy holds one for its whole upload (the put)
 * beside a short head or get. Three leaves room for both.
 */
const KEEP_CONCURRENCY = 3;

/**
 * Write only where nothing is kept yet (`If-None-Match: *`). R2 takes HTTP conditional headers
 * on `put` and returns null when the condition fails, so two sends racing cannot replace a copy
 * that a card may already be showing.
 */
const CREATE_ONLY = new Headers({ 'If-None-Match': '*' });

/** Project, chat and upload ids are ULIDs or UUIDs; nothing else may enter a key. */
const KEY_PART = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether a value may be one part of a kept attachment's key. */
export function isChatAttachmentKeyPart(value: string): boolean {
  return KEY_PART.test(value);
}

function keyPart(value: string, what: string): string {
  if (!isChatAttachmentKeyPart(value)) {
    throw new Error(`${what} is not safe for a chat attachment key`);
  }
  return value;
}

/** Everything kept for one project, ending in `/`. */
export function buildProjectChatAttachmentPrefix(projectId: string): string {
  return `${KEPT_PREFIX}/${keyPart(projectId, 'Project ID')}/`;
}

/** Where one sent attachment is kept. Throws on an id that could leave its project or chat. */
export function buildChatAttachmentKey(
  projectId: string,
  sessionId: string,
  uploadId: string
): string {
  return `${buildProjectChatAttachmentPrefix(projectId)}${keyPart(sessionId, 'Session ID')}/${keyPart(uploadId, 'Upload ID')}`;
}

export interface KeepChatAttachmentsInput {
  projectId: string;
  sessionId: string;
  /** Whose staged uploads these are: the person who sent the message. */
  uploaderUserId: string;
  attachments: readonly TaskAttachment[];
}

export interface KeepChatAttachmentsResult {
  kept: number;
  alreadyKept: number;
  failed: number;
}

type KeptOne = {
  outcome: 'kept' | 'alreadyKept';
  bytes: number;
  key: string;
  /** A first write failed, so a copy found afterwards may be that write having landed. */
  retried?: boolean;
};

async function copyOnce(
  r2: R2Bucket,
  input: KeepChatAttachmentsInput,
  attachment: TaskAttachment
): Promise<KeptOne> {
  const key = buildChatAttachmentKey(input.projectId, input.sessionId, attachment.uploadId);
  // A repeated send (a retried request, a resumed inbox reply) finds its copy and leaves it.
  // The check and the write are two steps, so two sends racing can both reach the write: the
  // write itself is create-only, and the one that loses leaves the first copy as it is.
  if (await r2.head(key)) return { outcome: 'alreadyKept', bytes: 0, key };
  const staged = await r2.get(
    buildAttachmentR2Key(input.uploaderUserId, attachment.uploadId, attachment.filename)
  );
  if (!staged) throw new Error('staged upload not found');
  let written: R2Object | null;
  try {
    // R2 to R2 as a stream: the Worker never holds the file.
    written = await r2.put(key, staged.body, {
      onlyIf: CREATE_ONLY,
      httpMetadata: {
        contentType: staged.httpMetadata?.contentType || attachment.contentType,
      },
      customMetadata: { filename: attachment.filename, uploaderUserId: input.uploaderUserId },
    });
  } catch (err) {
    // Let go of the staged read; a stream nobody drains holds its connection.
    await staged.body.cancel().catch(() => undefined);
    throw err;
  }
  if (!written) {
    // Another send kept it between the check and the write. Its copy stands.
    await staged.body.cancel().catch(() => undefined);
    return { outcome: 'alreadyKept', bytes: 0, key };
  }
  return { outcome: 'kept', bytes: staged.size, key };
}

/**
 * Whether the project's row is still there, read from the primary: the request's own D1 session
 * may answer from a replica that has not seen a deletion yet (`lib/d1-session.ts`).
 */
async function projectExists(database: D1Database, projectId: string): Promise<boolean> {
  const row = await resolveD1BindingIdentity(database)
    .prepare('SELECT 1 AS present FROM projects WHERE id = ?')
    .bind(projectId)
    .first<{ present: number }>();
  return row !== null;
}

/**
 * A project deleted while its files were being copied: its cleanup may have listed the prefix
 * before these copies landed, so nothing would ever remove them. Deleting a project removes its
 * row first and lists after, and this reads the row after the copies are written, so one of the
 * two always sees the other. Returns whether it removed them. An unreadable row removes nothing.
 */
async function dropCopiesOfDeletedProject(
  env: Pick<Env, 'R2' | 'DATABASE'>,
  input: KeepChatAttachmentsInput,
  written: string[]
): Promise<boolean> {
  if (written.length === 0) return false;
  try {
    if (await projectExists(env.DATABASE, input.projectId)) return false;
    await env.R2.delete(written);
    log.warn('chat_attachments.dropped_for_deleted_project', {
      projectId: input.projectId,
      sessionId: input.sessionId,
      dropped: written.length,
    });
    return true;
  } catch (err) {
    log.error('chat_attachments.deleted_project_check_failed', {
      projectId: input.projectId,
      sessionId: input.sessionId,
      written: written.length,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** One copy, tried again once from a fresh read: a stream that failed cannot be reused. */
async function keepOne(
  r2: R2Bucket,
  input: KeepChatAttachmentsInput,
  attachment: TaskAttachment
): Promise<KeptOne> {
  try {
    return await copyOnce(r2, input, attachment);
  } catch {
    return { ...(await copyOnce(r2, input, attachment)), retried: true };
  }
}

/**
 * Keep a copy of each attachment of a message that is about to be accepted. Callers await it
 * before the message exists, because the message's cards read these copies as soon as it is
 * shown. Never throws: the files still reach the agent from the staged copy, so a copy that
 * fails only means the card later says the file is not kept. Each failure is logged with its ids.
 * Copies written for a project that was deleted meanwhile are removed again and count as failed.
 *
 * Bound (rule 81): one message carries at most `ATTACHMENT_MAX_FILES` files and
 * `ATTACHMENT_UPLOAD_BATCH_MAX_BYTES` in total, checked before this runs (`validateAttachments`),
 * and every file is copied before this returns. `KEEP_CONCURRENCY` copies run at a time. The
 * send waits for the copy, so its time is logged with the bytes copied (`chat_attachments.kept`).
 */
export async function keepChatAttachments(
  env: Pick<Env, 'R2' | 'DATABASE'>,
  input: KeepChatAttachmentsInput
): Promise<KeepChatAttachmentsResult> {
  const result: KeepChatAttachmentsResult = { kept: 0, alreadyKept: 0, failed: 0 };
  if (input.attachments.length === 0) return result;
  const startedAt = Date.now();
  let bytes = 0;
  const outcomes = new Array<PromiseSettledResult<KeptOne>>(input.attachments.length);
  let next = 0;
  const worker = async () => {
    while (next < input.attachments.length) {
      const index = next++;
      const attachment = input.attachments[index] as TaskAttachment;
      try {
        outcomes[index] = { status: 'fulfilled', value: await keepOne(env.R2, input, attachment) };
      } catch (reason) {
        outcomes[index] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(KEEP_CONCURRENCY, input.attachments.length) }, worker)
  );
  // What this call wrote, or may have: a write that failed and was then found kept.
  const written: KeptOne[] = [];
  outcomes.forEach((outcome, index) => {
    if (outcome.status === 'fulfilled') {
      result[outcome.value.outcome] += 1;
      bytes += outcome.value.bytes;
      if (outcome.value.outcome === 'kept' || outcome.value.retried) written.push(outcome.value);
      return;
    }
    result.failed += 1;
    log.error('chat_attachments.keep_failed', {
      projectId: input.projectId,
      sessionId: input.sessionId,
      uploaderUserId: input.uploaderUserId,
      uploadId: input.attachments[index]?.uploadId,
      error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
    });
  });
  const dropped = await dropCopiesOfDeletedProject(
    env,
    input,
    written.map((one) => one.key)
  );
  if (dropped) {
    for (const one of written) {
      result[one.outcome] -= 1;
      result.failed += 1;
    }
  }
  if (result.kept > 0 || result.failed > 0) {
    log.info('chat_attachments.kept', {
      projectId: input.projectId,
      sessionId: input.sessionId,
      ...result,
      bytes,
      durationMs: Date.now() - startedAt,
    });
  }
  return result;
}

/** What the read route needs to know about a kept attachment before reading it. */
export interface KeptChatAttachment {
  key: string;
  size: number;
  /** As uploaded; `application/octet-stream` when the upload stated none. */
  contentType: string;
  filename: string;
}

/** A kept attachment's facts, or null when nothing is kept under these ids. */
export async function findKeptChatAttachment(
  r2: R2Bucket,
  projectId: string,
  sessionId: string,
  uploadId: string
): Promise<KeptChatAttachment | null> {
  const key = buildChatAttachmentKey(projectId, sessionId, uploadId);
  const object = await r2.head(key);
  if (!object) return null;
  return {
    key,
    size: object.size,
    contentType: object.httpMetadata?.contentType || 'application/octet-stream',
    filename: object.customMetadata?.filename || uploadId,
  };
}

/** Delete every attachment kept for a project. Used when the project is deleted. */
export async function deleteProjectChatAttachments(
  r2: R2Bucket,
  projectId: string,
  batchSize: number
): Promise<R2PrefixCleanupStats> {
  return deleteR2ObjectsUnderPrefix(
    r2,
    buildProjectChatAttachmentPrefix(projectId),
    batchSize,
    'project chat attachment'
  );
}
