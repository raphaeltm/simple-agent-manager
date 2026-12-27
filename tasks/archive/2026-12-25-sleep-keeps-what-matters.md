# Sleep Keeps What Matters

SAM idea `01MAQ134AW01VY9C4PK344Z2RD`, PR A (steps 1 and 2). Raphaël approved it on 2026-12-25:
CI green and stress tested on staging. Step 3 (ask the agent, then leave out the biggest
downloads) is a later PR.

## Problem

One oversized thing in HOME makes the whole sleep save fail. After three failures the session
falls back to a fresh agent built from the transcript and loses everything outside Git. Real
cases: a Go toolchain whose archive was 279,275,520 bytes against the 268,435,456-byte budget, a
473,135,469-byte Claude log and a 266,462,375-byte Codex log. Nothing tells an agent that its
machine sleeps, or what survives.

## Research Findings

1. HOME is an uncompressed tar. Budget selection counts file contents only, then the whole
   archive (with tar headers and padding) is checked against the budget and rejected
   (`buildContainerSnapshotArchiveList`, `copyContainerSnapshotArtifact`).
2. Everything in HOME has the same importance. A vanished or unreadable file, the 100,000-entry
   cap or the 32 MiB inventory cap on unimportant files fails the save of the conversation too.
   The standalone path (`createSessionStateTarWithContext`) has the same shape (rule 61).
3. Only `available`/`none` with no `skipped` entries may release compute
   (`verifySessionSnapshotArtifactsForSleep`, `session-snapshot-complete.ts`). `omitted` is the
   precedent for a record that does not degrade (rule 78 §8).
4. Antigravity conversations (`.gemini/antigravity-acp`) are not in `isHarnessSnapshotPath`.
5. Claude logs store each image twice in one line (message content and `toolUseResult`). On a
   470 MB synthetic image-heavy log gzip level 1 gives 432 MB, still over budget; zstd gives
   about 201 MB in 0.6 s with under 60 MB of heap. Decision: zstd, 8 MiB window
   (`klauspost/compress` is already a dependency).
6. VM wakes only run on the required agent release (rule 54), so an old reader is possible only
   for an Instant container during an image rollout.
7. Files attached to a chat live in `/workspaces/.private/<uploadId>`, outside HOME and the
   repository. Neither capture path saves them, so they are gone after a VM wake.
8. A session restored through LoadSession gets no notice of what was not saved
   (`sessionRecoveryRestoredPrompt` returns null for a queued-message wake).
9. The fallback notice says "Files outside the repository" are gone without naming the cause.
10. `get_instructions` and the bootstrap prompt never mention sleep.

## Design

- **Tiers.** Required: harness state (HOME and external harness roots). Then `~/keep`. Then
  attached files. Then the rest of HOME. Order: required HOME, then the WIP bundle, then
  optional HOME in the room that is left, so optional files can never displace the repository.
- **Groups.** Optional files are grouped by directory (`~/go`, `~/.cache/<x>`, `~/keep/<x>`),
  smallest group first. A group is saved whole or left out whole: half a toolchain is worse than
  none.
- **Streaming.** `tar` output is read by the VM agent and written as a compressed tar on the
  host, one zstd frame per group. If a group passes the byte limit, the file is truncated back to
  the group's start and the group is recorded as left out. The limit is on real output bytes, so
  it includes archive overhead.
- **Manifest.** `leftOut` (bounded), `leftOutCount` and
  `artifacts.home.compression`/`uncompressedBytes`. Leaving out optional files keeps the snapshot
  `available`/`none`. A required file that cannot be saved degrades it, as today.
- **Compatibility.** The agent compresses only when prepare advertises it. The restore request
  says which compression the agent reads; the Worker refuses to hand a compressed archive to an
  agent that does not. Uncompressed archives restore as before.
- **Uncompressed limit** (2 GiB default, admin settings registry) bounds read time and the disk a
  restore can fill.
- **Agent knows.** `get_instructions` explains sleep and `~/keep`. After a restore that left
  things out, the next prompt carries a short note.

### Throughput (rule 81)

Limit of the input: 2 GiB uncompressed by default, 100,000 entries per archive. Compression
measured at ~800 MB/s on a workstation core; at an assumed 150 MB/s on a shared vCPU the default
limit takes ~14 s and the setting's 16 GiB maximum ~2 min, plus upload of at most 256 MiB. All of
it is inside the existing 15-minute capture deadline. A wake reads the same bytes once to validate
the archive and once to write it, and zstd decompresses faster than it compresses, so the default
limit adds well under a minute. A capture is one attempt; nothing is deferred to a later tick.

## Implementation Checklist

### VM agent

- [x] Tier and group classification, shared by both runtimes, incl. `.gemini/antigravity-acp`
- [x] Streaming archive writer: frames per group, rollback, byte limit, uncompressed limit
- [x] Container capture uses it; optional errors and caps never fail the required tier
- [x] Standalone capture uses it
- [x] Required HOME, then WIP, then optional HOME in the room left
- [x] Attached files saved and restored in both runtimes
- [x] Restore reads zstd and plain archives without an uncompressed staging copy where possible
- [x] Manifest `leftOut*` and `compression`; note on the first prompt after restore
- [x] `~/keep` is saved before other optional files. SAM does not create it: the guidance tells the
      agent to, so workspaces that never need it stay clean

### Control plane

- [x] Manifest schema, sanitizer, types; `leftOut` stays sleepable
- [x] Prepare advertises compression and the uncompressed limit (admin setting)
- [x] Restore gate for agents that cannot read zstd
- [x] Corrected sleep fallback text
- [x] Sleep guidance in `get_instructions`

### Docs

- [x] `instant-sessions.md`, `configuration.md`, `concepts.mdx`, `admin-settings.md`, env-reference, rule 78

## Acceptance Criteria

- [x] HOME with a Go toolchain and module cache over the budget sleeps `available`/`none`; the
      conversation, `~/keep` and repository work return; what was left out is recorded
      (`TestSleepLeavesOutAnOversizedToolchainAndKeepsTheRest`, `TestReadOnlyFoldersAndFilesWake`)
- [x] A conversation log over 256 MB that compresses under the budget survives a sleep
      (`TestSleepSavesAConversationLogLargerThanTheBudget`, at a reduced budget; full size on staging)
- [x] A vanished or unreadable optional file does not fail the save
      (`TestSleepSurvivesOptionalFilesThatVanish`, `TestSleepSurvivesUnreadableOptionalFiles`)
- [x] Required state that does not fit still degrades and takes the existing fallback
      (`TestSleepStillDegradesWhenConversationStateDoesNotFit`, `session-sleep-bounded-fallback.test.ts`)
- [x] Attached files are present after a wake (`TestAttachedFilesSurviveSleep`)
- [x] An uncompressed snapshot from before this change still restores
      (`TestSleepWithoutAdvertisedCompressionStaysAPlainTar`)
- [x] A woken agent is told what was left out (`TestWokenAgentIsToldOnceWhatWasLeftOut`)

Repeated real sleeps and wakes of these cases on staging, on both runtimes, are a merge gate. The
evidence is in PR #3283.

## Review findings

Seven local reviewers; the results are in PR #3283. Fixed in the branch: a cut-short listing of
conversation files was accepted; read-only folders (a Go module cache) broke an Instant wake; state
behind a linked folder, or moved within HOME with `CODEX_HOME`, was treated as optional; a killed
`tar` could look like a complete archive. A second Go review of those fixes found four more, also
fixed: an unrelated broken link in HOME failed a VM's save; a linked `CODEX_HOME` failed every save;
state behind a link inside HOME was lost without a sign; and `CLAUDE_CONFIG_DIR=~/.config` would have
saved credentials HOME excludes. A review of the merge with #3284 found no lost protection; fixed from
it: attached files that could not be restored were only logged (the agent is now told), and a failed
unpack of a kept save could leave a partial result that the next run called usable. Deferred, because it predates this work:
`tasks/backlog/2026-12-25-snapshot-credential-exclusions-other-harnesses.md`.

## References

Rules 41, 50, 54, 61, 62, 73, 78, 81. `tasks/archive/2026-10-03-session-snapshot-sleep-loop.md`,
`2026-12-10-session-sleep-failure-causes.md`, `2026-11-17-transcript-only-sleep-wake.md`.
