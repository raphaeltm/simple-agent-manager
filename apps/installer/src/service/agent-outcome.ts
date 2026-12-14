// Shared answer shapes and body parsing of the agent API (agent-api.ts and its route modules).
export const BODY_LIMIT = 4096;

export interface Outcome {
  status: number;
  body: Record<string, unknown>;
  /** A fixed reason code for the audit log, when the call was refused or failed. */
  reason?: string;
  commit?: string;
  jobId?: string;
  tokenId?: string;
  headers?: Record<string, string>;
}

export const refused = (
  status: number,
  error: string,
  message: string,
  extra: Record<string, unknown> = {}
): Outcome => ({
  status,
  body: { error, message, ...extra },
  reason: error,
});

export function bounded(
  value: string | undefined,
  fallback: number,
  low: number,
  high: number
): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= low && parsed <= high ? parsed : fallback;
}

/** Reads a bounded JSON object body; an empty body is `{}`. */
export async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  if (Number(request.headers.get('Content-Length') || 0) > BODY_LIMIT) return null;
  const reader = request.body?.getReader();
  if (!reader) return {};
  const decoder = new TextDecoder();
  let text = '',
    size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > BODY_LIMIT) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(part.value, { stream: true });
  }
  text += decoder.decode();
  if (!text.trim()) return {};
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export const invalidBody = () =>
  refused(400, 'INVALID_BODY', `Send a JSON object of at most ${BODY_LIMIT} bytes`);
