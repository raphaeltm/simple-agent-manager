/**
 * GET /api/projects/:projectId/sessions/:sessionId/attachments/:uploadId
 *
 * The bytes of a file a person sent in this chat (a chat message or an inbox reply), so their
 * browser can show it again. Kept by `keepChatAttachments` just before the message was accepted.
 * `HEAD` answers with the same status and headers and no body, and ignores `Range`.
 *
 * Who may read: whoever may read the chat's messages, which is a project member with
 * `task:read` (the rule of the messages route and of the inbox's context read), so in a shared
 * chat a teammate's uploads too. The object key
 * is built from this route's project and chat, so no id in the request can reach a file sent
 * elsewhere.
 *
 * Inline only for pictures, video, sound and PDFs the file serving policy allows, under its
 * headers; `?download=1`
 * serves any kept file as a download. `?maxBytes` lowers the inline ceiling for this request,
 * as on the Library preview.
 *
 * I/O (rule 60, read-only budget 8): one D1 read (membership), one Durable Object call (the
 * chat exists), one R2 head, one R2 read, and for a PDF one more 5-byte read of its signature.
 */
import { resolveEffectiveMimeType } from '@simple-agent-manager/shared';
import { drizzle } from 'drizzle-orm/d1';
import type { Hono } from 'hono';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { requireRouteParam } from '../lib/route-helpers';
import { getUserId } from '../middleware/auth';
import { errors } from '../middleware/error';
import { requireProjectCapability } from '../middleware/project-auth';
import { findKeptChatAttachment, isChatAttachmentKeyPart } from '../services/chat-attachments';
import {
  downloadResponseHeaders,
  hasPreviewableContent,
  inlinePreviewCeiling,
  inlinePreviewResponseHeaders,
  isInlinePreviewable,
  parseByteRange,
  PDF_SIGNATURE_BYTES,
} from '../services/file-serving-policy';
import * as projectDataService from '../services/project-data';

/**
 * A sent attachment is shown only as a picture, a video, sound or a PDF: the kinds its viewer
 * opens. The Library also renders pages and Markdown; a sent file of those kinds is a download.
 */
function isShownInline(effectiveMime: string): boolean {
  const media = /^(image|video|audio)\//.test(effectiveMime) || effectiveMime === 'application/pdf';
  return media && isInlinePreviewable(effectiveMime);
}

export function registerChatAttachmentRoute(chatRoutes: Hono<{ Bindings: Env }>): void {
  chatRoutes.get('/:sessionId/attachments/:uploadId', async (c) => {
    const userId = getUserId(c);
    const projectId = requireRouteParam(c, 'projectId');
    const sessionId = requireRouteParam(c, 'sessionId');
    const uploadId = requireRouteParam(c, 'uploadId');
    const db = drizzle(c.env.DATABASE, { schema });

    await requireProjectCapability(db, projectId, userId, 'task:read');
    // An id that could not be part of a key names nothing that was ever kept.
    if (!isChatAttachmentKeyPart(sessionId) || !isChatAttachmentKeyPart(uploadId)) {
      throw errors.notFound('Attachment');
    }
    // Kept for the life of the chat: no chat, no file, even if its object outlived it.
    const session = await projectDataService.getSession(c.env, projectId, sessionId);
    if (!session) throw errors.notFound('Attachment');

    const kept = await findKeptChatAttachment(c.env.R2, projectId, sessionId, uploadId);
    if (!kept) throw errors.notFound('Attachment');

    if (c.req.query('download') !== undefined) {
      const headers = downloadResponseHeaders(kept.contentType, kept.filename, kept.size);
      if (c.req.method === 'HEAD') return new Response(null, { status: 200, headers });
      const object = await c.env.R2.get(kept.key);
      if (!object) throw errors.notFound('Attachment');
      return new Response(object.body, { status: 200, headers });
    }

    const effectiveMime = resolveEffectiveMimeType(kept.contentType, kept.filename);
    if (!isShownInline(effectiveMime)) {
      throw errors.badRequest('File type is not supported for inline preview');
    }
    if (kept.size > inlinePreviewCeiling(c.env, c.req.query('maxBytes'))) {
      throw errors.badRequest('File is too large for inline preview');
    }
    if (effectiveMime === 'application/pdf') {
      // A PDF is served under a looser CSP than anything else, so it must be one.
      const head = await c.env.R2.get(kept.key, {
        range: { offset: 0, length: PDF_SIGNATURE_BYTES },
      });
      if (!head || !hasPreviewableContent(effectiveMime, await head.arrayBuffer())) {
        throw errors.badRequest('File type is not supported for inline preview');
      }
    }

    const headers = inlinePreviewResponseHeaders(effectiveMime, kept.filename, c.env);
    // A range applies to GET only (RFC 9110 §14.2): HEAD describes the whole file.
    const range = c.req.method === 'GET' ? parseByteRange(c.req.header('Range'), kept.size) : null;
    if (range === 'unsatisfiable') {
      // An error like any other from this API: a JSON body, not an empty one typed as the file.
      return c.json(
        {
          error: 'RANGE_NOT_SATISFIABLE',
          message: 'The requested range is past the end of the file',
        },
        416,
        {
          'Content-Range': `bytes */${kept.size}`,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        }
      );
    }
    const start = range ? range.start : 0;
    const length = (range ? range.end + 1 : kept.size) - start;
    headers['Content-Length'] = String(length);
    if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${kept.size}`;
    const status = range ? 206 : 200;
    if (c.req.method === 'HEAD') return new Response(null, { status, headers });
    // An empty file has no range to ask R2 for.
    const object = await c.env.R2.get(
      kept.key,
      length > 0 ? { range: { offset: start, length } } : undefined
    );
    if (!object) throw errors.notFound('Attachment');
    return new Response(object.body, { status, headers });
  });
}
