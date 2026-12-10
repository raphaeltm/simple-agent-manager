// The running service bundle's content hash, reported by /health as its version.
//
// scripts/build-service.mjs bundles the service with SERVICE_BUNDLE_VERSION still set
// to the placeholder below, hashes that text (SHA-256), and writes the hash in place
// of the placeholder. A bundle therefore carries its own version, and anyone holding
// the bytes can check it: put the placeholder back and hash again
// (verifyServiceBundle). Unbundled sources (unit tests) report the placeholder.
export const SERVICE_BUNDLE_VERSION: string = '@@sam-service-bundle-version@@';

/**
 * The placeholder, built at run time so that a bundle contains the literal exactly
 * once (the SERVICE_BUNDLE_VERSION initializer). build-service.mjs refuses a bundle
 * where it appears any other number of times.
 */
export function serviceVersionPlaceholder(): string {
  return ['@@sam-service', 'bundle-version@@'].join('-');
}

export async function sha256Hex(data: string | ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** True when `text` is a stamped service bundle whose embedded version is `version`. */
export async function verifyServiceBundle(text: string, version: string): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(version) || text.split(version).length !== 2) return false;
  return (await sha256Hex(text.replace(version, serviceVersionPlaceholder()))) === version;
}
