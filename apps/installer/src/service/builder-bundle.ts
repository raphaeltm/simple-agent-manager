// Captures the deployed commit's installation service bundle from a completed
// builder container, before the builder stops it, and keeps it in the private
// BUILDER_ARTIFACTS bucket for the coordinator's self-update (self-update.ts).
//
// Trust: the container ran the approved, verified source commit with the
// installation's deployment token, so a bundle it built adds no authority. The
// builder still pins what it received (size, SHA-256, self-hash) so the coordinator
// can refuse anything else it later reads from storage.
import { sha256Hex, verifyServiceBundle } from './version';

/** What the builder records about a completed job's service bundle. */
export interface ServiceBundleRecord {
  /** ready: stored and verified; unavailable: the source has no bundle step; failed: see reason. */
  status: 'ready' | 'unavailable' | 'failed';
  version?: string;
  sha256?: string;
  bytes?: number;
  reason?: string;
}
/** The supervisor's report (builder-supervisor.ts); untrusted until checked. */
export interface ReportedServiceBundle {
  status?: unknown;
  version?: unknown;
  sha256?: unknown;
  bytes?: unknown;
}
interface ContainerPort {
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

export const DEFAULT_SERVICE_BUNDLE_MAX_BYTES = 10 * 1024 * 1024; // Workers Paid script limit.
const HEX64 = /^[a-f0-9]{64}$/;

export function serviceBundleKey(jobId: string): string {
  return 'installer/jobs/' + jobId + '/service-bundle.js';
}

export function serviceBundleMaxBytes(configured: string | undefined): number {
  const value = Number(configured);
  return Number.isSafeInteger(value) && value > 0 && value <= DEFAULT_SERVICE_BUNDLE_MAX_BYTES
    ? value
    : DEFAULT_SERVICE_BUNDLE_MAX_BYTES;
}

export async function captureServiceBundle(input: {
  port: ContainerPort;
  nonce: string;
  jobId: string;
  reported: ReportedServiceBundle | undefined;
  artifacts: R2Bucket | undefined;
  maxBytes: number;
}): Promise<ServiceBundleRecord> {
  const { reported } = input;
  if (!reported || reported.status === 'unavailable') return { status: 'unavailable' };
  if (
    reported.status !== 'ready' ||
    typeof reported.version !== 'string' ||
    !HEX64.test(reported.version) ||
    typeof reported.sha256 !== 'string' ||
    !HEX64.test(reported.sha256) ||
    typeof reported.bytes !== 'number' ||
    !Number.isSafeInteger(reported.bytes) ||
    reported.bytes < 1 ||
    reported.bytes > input.maxBytes
  )
    return { status: 'failed', reason: 'The service bundle could not be built' };
  if (!input.artifacts) return { status: 'failed', reason: 'No storage for the service bundle' };
  try {
    const bundleUrl = 'http://builder/service-bundle'; // NOSONAR S5332: private workerd getTcpPort transport to this DO's container, never public HTTP.
    const response = await input.port.fetch(bundleUrl, {
      headers: { Authorization: 'Bearer ' + input.nonce },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok || !response.body)
      return { status: 'failed', reason: 'The service bundle was not available' };
    // Never buffer more than the size the container reported (itself capped above).
    const bytes = await readCapped(response.body, reported.bytes);
    if (!bytes) return { status: 'failed', reason: 'The service bundle did not verify' };
    const text = new TextDecoder().decode(bytes);
    if (
      bytes.byteLength !== reported.bytes ||
      (await sha256Hex(bytes)) !== reported.sha256 ||
      !(await verifyServiceBundle(text, reported.version))
    )
      return { status: 'failed', reason: 'The service bundle did not verify' };
    await input.artifacts.put(serviceBundleKey(input.jobId), bytes, {
      customMetadata: { version: reported.version, sha256: reported.sha256 },
    });
    return {
      status: 'ready',
      version: reported.version,
      sha256: reported.sha256,
      bytes: reported.bytes,
    };
  } catch {
    return { status: 'failed', reason: 'The service bundle could not be transferred' };
  }
}

/** Reads a body of at most `limit` bytes; null when it is longer. */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  limit: number
): Promise<ArrayBuffer | null> {
  const reader = body.getReader();
  const bytes = new Uint8Array(limit);
  let length = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) return bytes.slice(0, length).buffer;
    if (length + part.value.byteLength > limit) {
      await reader.cancel();
      return null;
    }
    bytes.set(part.value, length);
    length += part.value.byteLength;
  }
}
