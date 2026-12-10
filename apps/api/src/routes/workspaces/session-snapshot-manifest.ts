/**
 * The VM-agent snapshot manifest contract, split out of
 * `session-snapshots.ts` (`.claude/rules/18-file-size-limits.md`).
 */
import * as v from 'valibot';

import type { SessionSnapshotManifest } from '../../services/session-snapshots';

/** Upper bound on manifest.omitted entries accepted from an agent (agents send at most 50). */
export const SESSION_SNAPSHOT_OMITTED_ENTRIES_MAX = 200;

const LEGACY_OPENCODE_GENERATED_PATH_PREFIX = '~/.config/opencode/node_modules/';

// Full structural contract for a VM-agent-submitted snapshot manifest — mirrors
// SessionSnapshotManifest in services/session-snapshots.ts field-for-field.
// This replaces a blind `as unknown as SessionSnapshotManifest` cast; identity
// (chatSessionId/workspaceId/agentSessionId match) and business-rule checks
// (artifact size vs. R2 object size) remain as separate checks below.
const SessionSnapshotArtifactEntrySchema = v.object({
  sizeBytes: v.number(),
  sha256: v.optional(v.string()),
});

export const SessionSnapshotManifestSchema = v.object({
  version: v.literal(1),
  chatSessionId: v.string(),
  workspaceId: v.string(),
  agentSessionId: v.optional(v.string()),
  acpSessionId: v.optional(v.string()),
  agentType: v.optional(v.string()),
  harnessResumeMode: v.optional(v.literal('fresh')),
  workspaceMutationFenceId: v.optional(v.pipe(v.string(), v.minLength(1))),
  baseCommit: v.optional(v.string()),
  git: v.optional(
    v.object({
      branch: v.optional(v.string()),
      upstream: v.optional(v.string()),
      remote: v.optional(v.string()),
      detached: v.boolean(),
    })
  ),
  status: v.picklist(['pending', 'available', 'degraded', 'failed', 'expired']),
  degradation: v.picklist([
    'none',
    'home-skipped',
    'wip-skipped',
    'entries-skipped',
    'agent-context-skipped',
    'wip-only',
    'transcript-only',
  ]),
  skipped: v.array(
    v.object({
      path: v.string(),
      reason: v.string(),
      sizeBytes: v.optional(v.number()),
    })
  ),
  // Links, sockets, FIFOs and devices the snapshot did not contain because restore cannot
  // recreate them. Bounded by the agent (50 entries); omittedCount is the full total.
  omitted: v.optional(
    v.pipe(
      v.array(v.object({ path: v.string(), kind: v.string() })),
      v.maxLength(SESSION_SNAPSHOT_OMITTED_ENTRIES_MAX)
    )
  ),
  omittedCount: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  artifacts: v.object({
    home: v.optional(SessionSnapshotArtifactEntrySchema),
    wip: v.optional(SessionSnapshotArtifactEntrySchema),
  }),
  createdAt: v.string(),
});

/**
 * Snapshots from agents before 2026-12-10 recorded OpenCode's generated node_modules links as
 * skipped entries. They are regenerable, so such a snapshot is treated as complete.
 */
export function containsOnlyRegenerableOpenCodeSkips(manifest: SessionSnapshotManifest): boolean {
  return (
    manifest.skipped.length > 0 &&
    manifest.skipped.every(
      (entry) =>
        entry.reason === 'unsupported home entry type' &&
        entry.path.startsWith(LEGACY_OPENCODE_GENERATED_PATH_PREFIX)
    )
  );
}
