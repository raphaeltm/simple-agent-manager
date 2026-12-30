import { redactCredentialTokens } from '../lib/credential-token-redaction';

export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_SUFFIXES = [
  'authorization',
  'cookie',
  'apikey',
  'token',
  'secret',
  'password',
  'passwd',
  'pwd',
  'credentials',
  'credential',
  'privatekey',
  'accesskey',
  'userid',
  'ipaddress',
  'useragent',
] as const;

/** Share sensitivity rules between nested diagnostics, camelCase keys and env assignments. */
export function isSensitiveDiagnosticKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, '');
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

// Match only keys, so a harmless outer assignment cannot consume and hide nested secrets.
// Whole identifiers prevent repeated restarts within a long hyphenated key.
const DIAGNOSTIC_ASSIGNMENT = /(?<![A-Za-z0-9_-])([A-Za-z_][A-Za-z0-9_-]*)["']?\s*[:=]\s*/g;

function quotedCredentialEnd(value: string, start: number): number {
  const quote = value.charAt(start);
  let escaped = false;
  for (let index = start + 1; index < value.length; index++) {
    const character = value.charAt(index);
    if (escaped) escaped = false;
    else if (character === '\\') escaped = true;
    else if (character === quote) return index + 1;
  }
  return value.length;
}

function unquotedCredentialEnd(value: string, start: number, key: string): number {
  const remaining = value.slice(start);
  const authorization = /^(?:Bearer|Basic)[ \t]+[^\s,;]+/i.exec(remaining);
  if (authorization) return start + authorization[0].length;
  const normalizedKey = key.toLowerCase().replace(/[-_]/g, '');
  const header = normalizedKey.endsWith('authorization') || normalizedKey.endsWith('cookie');
  const boundary = remaining.search(header ? /[\r\n]/ : /[\s,;]/);
  return boundary < 0 ? value.length : start + boundary;
}

/** Consume a labelled credential, including escaped quotes or a complete JSON object/array. */
function credentialValueEnd(value: string, start: number, key: string): number {
  const first = value.charAt(start);
  if (first === '"' || first === "'") return quotedCredentialEnd(value, start);
  if (first !== '{' && first !== '[') return unquotedCredentialEnd(value, start, key);
  const closers = [first === '{' ? '}' : ']'];
  for (let index = start + 1; index < value.length; index++) {
    const character = value.charAt(index);
    if (character === '"' || character === "'") index = quotedCredentialEnd(value, index) - 1;
    else if (character === '{' || character === '[') closers.push(character === '{' ? '}' : ']');
    else if (character === closers.at(-1)) {
      closers.pop();
      if (closers.length === 0) return index + 1;
    }
  }
  // An unterminated labelled credential is still sensitive; discard its whole remainder.
  return value.length;
}

function redactAssignments(value: string): string {
  const chunks: string[] = [];
  let cursor = 0;
  for (const match of value.matchAll(DIAGNOSTIC_ASSIGNMENT)) {
    if (match.index < cursor || !isSensitiveDiagnosticKey(match[1] ?? '')) continue;
    const start = match.index + match[0].length;
    const end = credentialValueEnd(value, start, match[1] ?? '');
    const first = value.charAt(start);
    const quote = first === '"' || first === "'" ? first : '';
    chunks.push(value.slice(cursor, start), `${quote}${REDACTED}${quote}`);
    cursor = end;
  }
  return chunks.join('') + value.slice(cursor);
}

/** Secret shapes beyond the shared credential tokens (`lib/credential-token-redaction.ts`). */
const SECRET_PATTERNS = [
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bya29\.[0-9A-Za-z_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /(?<![A-Za-z0-9+._-])[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:[^\s/@]+@/gi,
  /([?&](?:access_token|api[_-]?key|token|secret|password|authorization)=)[^&#\s]+/gi,
  // Presigned object-store URLs (R2/S3 SigV4, GCS, Azure SAS): the signature and credential
  // scope are query parameters. Mirrors the VM agent's diagredact pattern.
  /([?&](?:x-amz-signature|x-amz-credential|x-amz-security-token|signature|sig)=)[^&#\s]+/gi,
  // The same SigV4 parameters joined by `&amp;` or a JSON `\u0026` escape, or with no URL around
  // them (an object store's XML error body echoing the request).
  /x-amz-(?:signature|credential|security-token)=[^&#\s"'<>\\]+/gi,
  /\b[a-fA-F0-9]{64,}\b/g,
  /\b[A-Za-z0-9+/]{80,}={0,2}\b/g,
] as const;

export function redactSecretPatterns(value: string): string {
  // Credential tokens first, so a whole token is replaced before a generic shape (long base64,
  // hex) can match only a fragment of it.
  return redactAssignments(
    SECRET_PATTERNS.reduce(
      (redacted, pattern) => redacted.replace(pattern, REDACTED),
      redactCredentialTokens(value, REDACTED)
    )
  );
}

const URL_QUERY_STRING = /(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]*/gi;

/**
 * Drop every URL query string, keeping scheme, host and path. Session snapshot diagnostics
 * quote transport errors that embed presigned R2 URLs; their whole query is the signature, and
 * signed URLs must never be stored. The VM agent strips them too
 * (`sanitizeSnapshotDiagnostic`); this is the control plane's own guard.
 */
export function redactUrlQueryStrings(value: string): string {
  return value.replace(URL_QUERY_STRING, '$1?[REDACTED]');
}

const SIGV4_PARAMETER = /x-amz-(?:signature|credential|security-token)=[^&#\s"'<>\\]+/gi;

/**
 * Only signed-URL material: URL query strings and SigV4 parameters wherever they appear. For
 * stored lifecycle errors that must stay readable (no generic secret-shape redaction).
 */
export function stripSignedUrlMaterial(value: string): string {
  return redactUrlQueryStrings(value).replace(SIGV4_PARAMETER, REDACTED);
}

/** Snapshot diagnostic text: URL queries removed, then credential shapes redacted. */
export function sanitizeSnapshotDiagnosticText(value: string): string {
  return redactSecretPatterns(redactUrlQueryStrings(value));
}
