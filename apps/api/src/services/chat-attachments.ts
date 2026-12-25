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
 */
import type { TaskAttachment } from '@simple-agent-manager/shared';

import type { Env } from '../env';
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

type KeptOne = { outcome: 'kept' | 'alreadyKept'; bytes: number };

async function copyOnce(
  r2: R2Bucket,
  input: KeepChatAttachmentsInput,
  attachment: TaskAttachment
): Promise<KeptOne> {
  const key = buildChatAttachmentKey(input.projectId, input.sessionId, attachment.uploadId);
  // A repeated send (a retried request, a resumed inbox reply) finds its copy and leaves it.
  // The check and the write are two steps, so two sends racing can both write: they write the
  // same bytes, because an upload id is minted by the server and staged under its uploader.
  if (await r2.head(key)) return { outcome: 'alreadyKept', bytes: 0 };
  const staged = await r2.get(
    buildAttachmentR2Key(input.uploaderUserId, attachment.uploadId, attachment.filename)
  );
  if (!staged) throw new Error('staged upload not found');
  try {
    // R2 to R2 as a stream: the Worker never holds the file.
    await r2.put(key, staged.body, {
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
  return { outcome: 'kept', bytes: staged.size };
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
    return copyOnce(r2, input, attachment);
  }
}

/**
 * Keep a copy of each attachment of a message that is about to be accepted. Callers await it
 * before the message exists, because the message's cards read these copies as soon as it is
 * shown. Never throws: the files still reach the agent from the staged copy, so a copy that
 * fails only means the card later says the file is not kept. Each failure is logged with its ids.
 *
 * Bound (rule 81): one message carries at most `ATTACHMENT_MAX_FILES` files and
 * `ATTACHMENT_UPLOAD_BATCH_MAX_BYTES` in total, checked before this runs (`validateAttachments`),
 * and every file is copied before this returns. `KEEP_CONCURRENCY` copies run at a time. The
 * send waits for the copy, so its time is logged with the bytes copied (`chat_attachments.kept`).
 */
export async function keepChatAttachments(
  env: Pick<Env, 'R2'>,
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
  outcomes.forEach((outcome, index) => {
    if (outcome.status === 'fulfilled') {
      result[outcome.value.outcome] += 1;
      bytes += outcome.value.bytes;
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
