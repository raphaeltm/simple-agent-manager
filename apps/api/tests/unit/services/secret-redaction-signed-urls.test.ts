import { describe, expect, it } from 'vitest';

import {
  redactSecretPatterns,
  redactUrlQueryStrings,
  sanitizeSnapshotDiagnosticText,
} from '../../../src/services/secret-redaction';

const SECRET = 'deadbeefcafef00dsignature';
const SIGNED =
  'https://acct.r2.cloudflarestorage.com/bucket/session-snapshots/c/g/home.tar' +
  `?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIDEXAMPLE%2F20261209%2Fauto%2Fs3&X-Amz-Date=20261209T200534Z&X-Amz-Signature=${SECRET}`;

describe('signed URL redaction', () => {
  it('redactSecretPatterns removes SigV4 signature and credential values', () => {
    const redacted = redactSecretPatterns(`Put "${SIGNED}": EOF`);
    expect(redacted).not.toContain(SECRET);
    expect(redacted).not.toContain('AKIDEXAMPLE');
  });

  it('redactUrlQueryStrings keeps scheme, host and path and drops the whole query', () => {
    expect(
      redactUrlQueryStrings(`Put "${SIGNED}": net/http: timeout awaiting response headers`)
    ).toBe(
      'Put "https://acct.r2.cloudflarestorage.com/bucket/session-snapshots/c/g/home.tar?[REDACTED]": net/http: timeout awaiting response headers'
    );
  });

  it('leaves text without a URL query unchanged', () => {
    const plain = 'artifact upload failed HTTP 401: Unauthorized (see https://example.test/docs)';
    expect(sanitizeSnapshotDiagnosticText(plain)).toBe(plain);
  });

  it('sanitizeSnapshotDiagnosticText covers both layers', () => {
    const text = sanitizeSnapshotDiagnosticText(`${SIGNED} Bearer abcdefghijklmnopqrstuvwxyz`);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });
});
