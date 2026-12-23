# Project Git experiments

Let a chat save an experiment from its current working tree to SAM and let another chat fetch the same commit, leaving the external checkout and publication workflow intact.

## Preflight and acceptance

Cross-component, business logic, security-sensitive and public behavior. Reuse the configured Artifacts backend or single-box Git. No new provider, credentials, UI or deployment settings. An empty internal remote avoids importing private history without a push. A first push can transfer every ancestor. Cloudflare limits a push to 64 MiB. Keep sleep backups independent.

- [ ] Project creation and existing workspace startup reserve one repo per eligible project in D1. Handle concurrency, quota, unavailable storage and project deletion. Internal-only projects keep their existing origin.
- [ ] Trace createWorkspaceOnNode and Instant restore into VM bootstrap and standalone prepare. Configure a separate remote without changing tracking or rewriting user remotes.
- [ ] Route the helper through the workspace git-token callback. Require live workspace, generation, project membership, current source access and the exact HTTPS destination. Check single-box authorization too.
- [ ] Explain save, verification, branch handoff and recovery through MCP and the agent guide.
- [ ] Exercise the real credential exchange and two checkouts. Test wrong paths, stale credentials, name collisions, concurrent creation, no sync, sleep and wake, and original source behavior.
- [ ] Verify on staging with fresh runtimes and run CI. Keep PR open.

References include rules 23, 28, 31, 34, 35, 54, 61 and 73. VM and Instant have different clone entry points. Origin is the recovery basis and must remain unchanged.
