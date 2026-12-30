import { redactSensitiveData } from './observability-cf-support';
import { REDACTED } from './secret-redaction';

// Report-only scrubbing: shared redaction also serves chat history and incident signatures,
// where credential-like prose must retain its established meaning and identity.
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

/** Agent-supplied reports can contain opaque credentials under prefixed/camelCase keys. */
function isSensitiveDiagnosticKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, '');
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

// Match only keys, so a harmless outer assignment cannot consume and hide nested secrets.
// Whole identifiers prevent repeated restarts within a long hyphenated key.
const DIAGNOSTIC_ASSIGNMENT = /(?<![A-Za-z0-9_-])([A-Za-z_][A-Za-z0-9_-]*)\\*["']?\s*[:=]\s*/g;

interface QuoteDelimiter {
  quote: string;
  slashes: number;
  text: string;
}

function quoteDelimiter(value: string, start: number): QuoteDelimiter | undefined {
  let end = start;
  while (value.charAt(end) === '\\') end++;
  const quote = value.charAt(end);
  if (quote !== '"' && quote !== "'") return undefined;
  return { quote, slashes: end - start, text: value.slice(start, end + 1) };
}

function quotedCredentialEnd(value: string, start: number, delimiter: QuoteDelimiter): number {
  let slashes = 0;
  for (let index = start + delimiter.text.length; index < value.length; index++) {
    const character = value.charAt(index);
    if (character === '\\') {
      slashes++;
      continue;
    }
    // JSON stringification doubles escapes: delimiters have 0, 1, 3, 7, ... slashes.
    // Interior escaped quotes have a different remainder, including at nested log depths.
    if (
      character === delimiter.quote &&
      slashes % (2 * (delimiter.slashes + 1)) === delimiter.slashes
    ) {
      return index + 1;
    }
    slashes = 0;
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
  const delimiter = quoteDelimiter(value, start);
  if (delimiter) return quotedCredentialEnd(value, start, delimiter);
  if (first !== '{' && first !== '[') return unquotedCredentialEnd(value, start, key);
  const closers = [first === '{' ? '}' : ']'];
  for (let index = start + 1; index < value.length; index++) {
    const character = value.charAt(index);
    // A failed backslash run was already scanned at its first character.
    const delimiter =
      character === '\\' && value.charAt(index - 1) === '\\'
        ? undefined
        : quoteDelimiter(value, index);
    if (delimiter) index = quotedCredentialEnd(value, index, delimiter) - 1;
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
    const quote = quoteDelimiter(value, start)?.text ?? '';
    chunks.push(value.slice(cursor, start), `${quote}${REDACTED}${quote}`);
    cursor = end;
  }
  return chunks.join('') + value.slice(cursor);
}

const URI_CREDENTIAL = /(?<![A-Za-z0-9+._-])[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:[^\s/@]+@/gi;

function redactReportValue<T>(value: T): T {
  if (typeof value === 'string') {
    return redactAssignments(value.replace(URI_CREDENTIAL, REDACTED)) as T;
  }
  if (Array.isArray(value)) return value.map((item) => redactReportValue(item)) as T;
  if (!value || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    result[key] = isSensitiveDiagnosticKey(key) ? REDACTED : redactReportValue(nested);
  }
  return result as T;
}

/** Apply canonical secret redaction, then stronger scrubbing only to agent report input. */
export function redactEnvironmentReportData<T>(value: T): T {
  return redactReportValue(redactSensitiveData(value));
}
