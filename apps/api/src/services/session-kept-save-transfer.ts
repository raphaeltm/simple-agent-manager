/**
 * Puts a kept save into its chat's running workspace.
 *
 * It goes through the workspace upload endpoint every VM agent already has (`handleFileUpload` in
 * `packages/vm-agent/internal/server/file_transfer.go`), so it needs no agent release and works the
 * same on VM and Instant. That endpoint takes at most 50 MB per file and a Worker has 128 MB of
 * memory, so the save is read from R2 and sent in parts.
 */
import type { Env } from '../env';
import { releaseArrayBuffer } from '../lib/release-array-buffer';
import { libraryMemoryHoldBudget, withLibraryMemory } from './library-memory';
import { buildUnpackScript, type UnpackPart } from './session-kept-save-unpack';
import type { KeptSave, SavedParts } from './session-kept-saves';
import { getTransferTimeout, uploadToWorkspace } from './workspace-file-transfer';

/** Below the agent's 50 MB file limit, with room for several transfers in one Worker. */
export const KEPT_SAVE_PART_BYTES = 16 * 1024 * 1024;

/** Empty means the endpoint's default folder: `.private`, next to the checkout and outside Git. */
const UPLOAD_FOLDER = '';

export class KeptSaveUnavailableError extends Error {}

interface PlannedPart {
  key: string;
  filename: string;
  offset: number;
  length: number;
}

export type KeptSaveTransfer =
  | { done: false; nextPart: number; partCount: number }
  | { done: true; partCount: number; script: string; totalBytes: number; lost: SavedParts };

/**
 * Send parts from `fromPart` until the save is complete or `budgetMs` has passed. At least one part
 * is sent per call, so repeating the call with `nextPart` always finishes: one call per part at
 * most (65 for a 1 GiB save), and usually far fewer.
 */
export async function sendKeptSave(
  env: Env,
  save: KeptSave,
  workspace: { vmBaseUrl: string; nodeId: string; workspaceId: string; userId: string },
  fromPart: number,
  budgetMs: number
): Promise<KeptSaveTransfer> {
  const startedAt = Date.now();
  const planned: PlannedPart[] = [];
  let totalBytes = 0;
  const plan = async (
    key: string | null,
    name: string,
    sha256: string | null
  ): Promise<UnpackPart | null> => {
    if (!key) return null;
    const object = await env.R2.head(key);
    if (!object) return null;
    totalBytes += object.size;
    const parts: string[] = [];
    for (let offset = 0; offset < Math.max(object.size, 1); offset += KEPT_SAVE_PART_BYTES) {
      const filename = `sam-kept-${save.id}-${name}.${String(parts.length).padStart(4, '0')}`;
      parts.push(filename);
      planned.push({
        key,
        filename,
        offset,
        length: Math.min(KEPT_SAVE_PART_BYTES, object.size - offset),
      });
    }
    return { name, sha256, parts };
  };
  const home = await plan(save.homeR2Key, 'home.tar', save.homeSha256);
  const wip = await plan(save.wipR2Key, 'changes.bundle', save.wipSha256);
  if (!home && !wip) throw new KeptSaveUnavailableError('The kept save is no longer in storage');
  if (fromPart >= planned.length) {
    throw new KeptSaveUnavailableError(`This save has ${planned.length} parts, numbered from 0`);
  }

  const upload = (filename: string, data: ArrayBuffer) =>
    uploadToWorkspace({ env, ...workspace, filename, data, targetPath: UPLOAD_FOLDER });

  let next = fromPart;
  while (next < planned.length) {
    if (next > fromPart && Date.now() - startedAt >= budgetMs) {
      return { done: false, nextPart: next, partCount: planned.length };
    }
    const part = planned[next];
    if (!part) break;
    await withLibraryMemory(
      async () => {
        const object = await env.R2.get(part.key, {
          range: { offset: part.offset, length: part.length },
        });
        if (!object) throw new KeptSaveUnavailableError('The kept save is no longer in storage');
        const data = await object.arrayBuffer();
        try {
          await upload(part.filename, data);
        } finally {
          releaseArrayBuffer(data);
        }
      },
      part.length,
      {
        holder: 'saved files recovery',
        maxHoldMs: libraryMemoryHoldBudget(getTransferTimeout(env), getTransferTimeout(env)),
      }
    );
    next++;
  }

  const script = `sam-kept-${save.id}-unpack.sh`;
  const text = buildUnpackScript({ saveId: save.id, baseCommit: save.baseCommit, home, wip });
  await upload(script, new TextEncoder().encode(text).buffer as ArrayBuffer);
  return {
    done: true,
    partCount: planned.length,
    script,
    totalBytes,
    lost: { home: save.homeR2Key !== null && !home, repository: save.wipR2Key !== null && !wip },
  };
}
