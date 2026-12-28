# Workspace traffic history and automatic audit

Ready PR requested, **do not merge**. Validate on staging and coordinate a separate short Mac check. Provide reviewed desktop and mobile captures and a narrated staging MP4 covering the terminal and UI.

## Findings and preflight

Cross-component, public surface, security-sensitive, UI. Node sysinfo counts a host interface and cannot attribute it. ResourceHistory samples in the Go agent feed the workspace chunk callback, compressed R2 history and D1 rollups. SessionResourceHistoryDrawer and sessions_read read those projections. Existing collector retry and summary idempotency must survive, including older uploads. Native Mac chats have an OS user without a dedicated interface. Linux owned slots share their network with their Docker helper. Instant lacks resource history.

- [x] Sample Linux workspace interfaces once, handle resets and gaps, carry optional deltas through storage, timeline and agent reports.
- [x] Record by default without project setup. Count only successful HTTPS tunnels through a workspace-local helper. Preserve existing proxies. Never intercept TLS or log content. Exclude direct sockets and distinguish incoming replies from unsolicited connections.
- [x] Project-scoped bounded summary, chat links, coverage and first-seen filter. No per-event remote writes. UI and agent access use the same query.
- [x] Test real launches, callback and UI, verify docs and review. First staging pass covered 28be4d14d. No firewall changes.
- [x] Verified automatic reporting on staging2 at bac5832b3. A fresh GCP chat with zero project variables uploaded 23 samples, four HTTPS destinations and a preview request on port 4333. See PR #3330 for the walkthrough.

## Lifecycle checks (level 2)

| Event | Decision and observable result |
|---|---|
| First reading, interface change or reset | Start a new baseline, leave the interval absent. Two comparable readings can produce a real zero. |
| Project agent starts | Attach automatically when the control plane supports auditing and a collector is present. Preserve existing proxies. |
| Relay start failure or exit | Mark incomplete coverage, clean up with the agent. Sessions must never share relays. |
| Sample flush or retry | Swap counters under collector lock. Replaying a chunk replaces the same expiring entry. Separate chunks commute. |
| Late upload | Reject expired observations and keep accepted observations separate from byte samples. |
| No matching project access | Refuse before reading. Ignore malformed rows and report partial results. |

Bound the project query to 100 newest uploads (25 workspace-hours at default 15-minute cadence), 64 destinations per upload by default (128 maximum). Explicitly signal truncation. No enforcement or production deployment in this change.
