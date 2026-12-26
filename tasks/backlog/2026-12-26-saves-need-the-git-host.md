# A sleep save needs the Git host, and the last save before eviction has no network

Found while reviewing PR #3272 (2026-12-26).

## Problem

Saving a chat's repository asks `origin` for its refs (`snapshotRemoteAdvertisement` in
`packages/vm-agent/internal/server/session_snapshot_remote.go`). Three consequences:

1. When the Git host does not answer, the uncommitted work is not saved. After the bounded retries, the
   sleep falls back to the transcript, the exact commit and an earlier capture.
2. In a clone without old file contents, `git bundle create` also downloads the old versions of files
   changed in pushed commits of the chat's branch. A host that answers `ls-remote` but refuses downloads
   (a rate limit, a partial outage) now makes the save fail too. VM workspaces clone this way since
   PR #3272, Instant workspaces since July.
3. The last capture before eviction runs in a helper container with `--network none`
   (`eviction_snapshot_helper.go`). From reading the code, its repository part cannot succeed for a
   repository with a remote. **Not yet reproduced.**

## Acceptance criteria

- [ ] Reproduce 3, or show in a test why it does not happen
- [ ] A save succeeds without the Git host: when the host cannot be asked, use what the local clone knows
      was published, and never leave unpushed work out
- [ ] Tests with a real Git server that is down, that refuses only downloads, and that has no network
