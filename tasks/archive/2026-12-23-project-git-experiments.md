# Project Git experiments

> **Archived 2026-12-28 (weekly reconciliation):** shipped in #3218 (`75be2c46044c`, merged
> 2026-12-23, `main` CI green).

Let a chat save an experiment from its current working tree to SAM and let another chat fetch the same commit, leaving the external checkout and publication workflow intact.

## Preflight and acceptance

Cross-component, business logic, security-sensitive and public behavior. Reuse the configured Artifacts backend or single-box Git. No new provider, credentials, UI or deployment settings. An empty internal remote avoids importing private history without a push. A first push can transfer every ancestor. Cloudflare limits a push to 64 MiB. Keep sleep backups independent.

- [x] Project creation and existing workspace startup reserve one repo per eligible project in D1. Handle concurrency, quota, unavailable storage and project deletion. Internal-only projects keep their existing origin.
- [x] Trace createWorkspaceOnNode and Instant restore into VM bootstrap and standalone prepare. Configure a separate remote without changing tracking or rewriting user remotes.
- [x] Route the helper through the workspace git-token callback. Require live workspace, generation, project membership, current source access and the exact HTTPS destination. Check single-box authorization too.
- [x] Explain save, verification, branch handoff and recovery through MCP and the agent guide.
- [x] Exercise the real credential exchange and two checkouts. Test wrong paths, stale credentials, name collisions, concurrent creation, no sync, sleep and wake, and original source behavior.
- [x] Verify on staging with fresh runtimes and run CI.

References include rules 23, 28, 31, 34, 35, 54, 61 and 73. VM and Instant have different clone entry points. Origin is the recovery basis and must remain unchanged.

## Verification

On December 23, a fresh staging VM pushed an experiment to SAM from an existing GitHub project. A separate Instant workspace fetched the same commit before and after sleep. GitHub's main branch stayed unchanged and the experiment never appeared on GitHub. Both workspaces ran the same agent build. The test branch, temporary profile and compute were removed.

All 12 standard smoke tests passed on rerun. The database log check passed. The telemetry API returned HTTP 403, so the Workers check was skipped. [PR #3218](https://github.com/raphaeltm/simple-agent-manager/pull/3218) records the runtime versions and [CI results](https://github.com/raphaeltm/simple-agent-manager/actions/runs/51389091518).
