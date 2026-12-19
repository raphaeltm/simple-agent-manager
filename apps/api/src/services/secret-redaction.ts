import { redactCredentialTokens } from '../lib/credential-token-redaction';

export const REDACTED = '[REDACTED]';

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
  /https?:\/\/[^\s/:@]+:[^\s/@]+@/gi,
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
  return SECRET_PATTERNS.reduce(
    (redacted, pattern) => redacted.replace(pattern, REDACTED),
    redactCredentialTokens(value, REDACTED)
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
