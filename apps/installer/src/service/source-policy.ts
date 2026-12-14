// Upstream source compatibility checks shared by the coordinator (update preview)
// and the builder (job start/resume). No browser-supplied origins, executable
// paths or credentials enter these public-source reads.
//
// When a build takes its source from the installation's internal repo (internal-repo.ts),
// the protocol file and entrypoints are read at that commit in the internal repo. The
// forward-only comparison asks GitHub: the internal repo mirrors GitHub `main`.
//
// Staging mode (staging-mode.ts) drops the order: any commit the internal repo holds may be
// built, backwards and from `agent/*` branches included, so neither the comparison nor GitHub's
// knowledge of the commit is asked. The installer protocol at the commit is still required.
import { internalRepoFile, type RepoAccess } from './internal-repo';
export const repository = 'https://api.github.com/repos/raphaeltm/simple-agent-manager';
const raw = 'https://raw.githubusercontent.com/raphaeltm/simple-agent-manager/';
const headers = { 'User-Agent': 'SAM-owner-maintenance', Accept: 'application/vnd.github+json' };
const paths: Record<string, string> = {
  bootstrap: 'scripts/deploy/installer-builder-bootstrap.sh',
  engine: 'scripts/deploy/installer-engine-cli.ts',
};
const capabilities = ['source-build', 'durable-maintenance', 'owner-binding', 'resumable-deploy'];

export interface SourceProof {
  protocolVersion: 1;
  sourceCommit: string;
  previousSourceCommit?: string;
}
export type SourceVerification =
  | { ok: true; proof: SourceProof }
  | { ok: false; reason: 'unsupported-source' | 'not-forward' | 'source-unavailable' };

interface Comparison {
  status: unknown;
  ahead_by: number;
  behind_by: unknown;
}
interface Protocol {
  schemaVersion: unknown;
  protocolVersion: unknown;
  capabilities: unknown;
  entrypoints: Record<string, unknown> | null | undefined;
}

/** Reads bounded JSON metadata. The caller's type describes the expected shape only. */
export async function json<T>(url: string, limit = 65536): Promise<T> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  if (response.status === 404) throw new Error('Source missing');
  if (!response.ok) throw new Error('Source unavailable');
  if (Number(response.headers.get('Content-Length') || 0) > limit)
    throw new Error('Invalid source metadata');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Invalid source metadata');
  const decoder = new TextDecoder();
  let text = '',
    size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('Invalid source metadata');
    }
    text += decoder.decode(part.value, { stream: true });
  }
  text += decoder.decode();
  return JSON.parse(text);
}

function messageOf(error: unknown): unknown {
  return error !== null && error !== undefined
    ? (error as { message?: unknown }).message
    : undefined;
}

// required: capabilities this job needs beyond the base set ('adoption' for a takeover and every
// update of an adopted installation: an older engine would ignore adoption settings and install a
// second SAM over the existing one).
// stagingMode: skip the forward-only comparison and the GitHub-knows-it check (see above).
export async function verifySource(
  sourceCommit: string,
  previousSourceCommit: string | undefined,
  required: string[] = [],
  internal?: RepoAccess,
  stagingMode = false
): Promise<SourceVerification> {
  const verified = await verifyAt(
    sourceCommit,
    previousSourceCommit,
    required,
    internal,
    stagingMode
  );
  // The internal repo is optional: when it cannot be read, GitHub verifies the same pinned
  // commit (the build's clone falls back the same way, installer-source-cache.mjs).
  if (internal && !verified.ok && verified.reason === 'source-unavailable')
    return verifyAt(sourceCommit, previousSourceCommit, required, undefined, stagingMode);
  return verified;
}

async function verifyAt(
  sourceCommit: string,
  previousSourceCommit: string | undefined,
  required: string[],
  internal: RepoAccess | undefined,
  stagingMode: boolean
): Promise<SourceVerification> {
  if (
    !/^[a-f0-9]{40}$/.test(sourceCommit) ||
    (previousSourceCommit !== undefined && !/^[a-f0-9]{40}$/.test(previousSourceCommit))
  )
    return { ok: false, reason: 'unsupported-source' };
  try {
    if (previousSourceCommit !== undefined && !stagingMode) {
      const compared = await json<Comparison>(
        repository +
          '/compare/' +
          previousSourceCommit +
          '...' +
          sourceCommit +
          '?per_page=1&page=2'
      );
      if (
        compared.status !== 'ahead' ||
        !Number.isSafeInteger(compared.ahead_by) ||
        compared.ahead_by < 1 ||
        compared.behind_by !== 0
      )
        return { ok: false, reason: 'not-forward' };
    }
    // Outside staging mode the internal repo is a mirror of GitHub: a commit GitHub does not
    // know is refused there too, so only commits the forward check above did not already
    // confirm are asked about. In staging mode the internal repo is the source of record.
    const protocolPath = 'scripts/deploy/installer-protocol.json';
    if (internal && previousSourceCommit === undefined && !stagingMode) {
      const known = await fetch(raw + sourceCommit + '/' + protocolPath, {
        method: 'HEAD',
        headers,
        signal: AbortSignal.timeout(10000),
      });
      if (known.status === 404) throw new Error('Source missing');
      if (!known.ok) throw new Error('Source unavailable');
    }
    const protocol: Protocol = internal
      ? JSON.parse(await internalRepoFile(internal, sourceCommit, protocolPath, 65536))
      : await json<Protocol>(raw + sourceCommit + '/' + protocolPath);
    const entrypoints = protocol.entrypoints;
    if (
      protocol.schemaVersion !== 1 ||
      protocol.protocolVersion !== 1 ||
      !Array.isArray(protocol.capabilities) ||
      [...capabilities, ...required].some(
        (value) => !(protocol.capabilities as unknown[]).includes(value)
      ) ||
      !entrypoints ||
      Object.entries(paths).some(([key, value]) => entrypoints[key] !== value)
    )
      return { ok: false, reason: 'unsupported-source' };
    for (const path of Object.values(paths)) {
      if (internal) {
        await internalRepoFile(internal, sourceCommit, path, 0);
        continue;
      }
      const response = await fetch(raw + sourceCommit + '/' + path, {
        method: 'HEAD',
        headers,
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) return { ok: false, reason: 'unsupported-source' };
    }
    return {
      ok: true,
      proof: {
        protocolVersion: 1,
        sourceCommit,
        ...(previousSourceCommit ? { previousSourceCommit } : {}),
      },
    };
  } catch (error) {
    return {
      ok: false,
      reason: messageOf(error) === 'Source missing' ? 'unsupported-source' : 'source-unavailable',
    };
  }
}

/** Whether a stored proof was issued for exactly this job's source and predecessor. */
export function proofMatches(
  proof: SourceProof | undefined,
  config: { sourceCommit: string; previousSourceCommit?: string }
): boolean {
  return (
    proof?.protocolVersion === 1 &&
    proof.sourceCommit === config.sourceCommit &&
    proof.previousSourceCommit === config.previousSourceCommit
  );
}
