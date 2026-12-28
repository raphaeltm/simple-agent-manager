# Workspace traffic history and opt-in audit

Ready PR requested, **do not merge**. Validate on staging and coordinate a separate short Mac check. Provide reviewed desktop and mobile captures and a narrated staging MP4 covering the terminal and UI.

## Findings and preflight

Cross-component, public surface, security-sensitive, UI. Node sysinfo counts a host interface and cannot attribute it. ResourceHistory samples in the Go agent feed the workspace chunk callback, compressed R2 history and D1 rollups. SessionResourceHistoryDrawer and sessions_read read those projections. Existing collector retry and summary idempotency must survive, including older uploads. Native Mac chats have an OS user without a dedicated interface. Linux owned slots share their network with their Docker helper. Instant lacks resource history.

- [ ] Sample Linux workspace interfaces once, handle resets and gaps, carry optional deltas through storage, timeline and agent reports.
- [ ] Add explicit opt-in via nonsecret project environment, record only successful HTTPS tunnels through a workspace-local helper. Preserve existing proxies. Never intercept TLS or log content. Exclude direct sockets and distinguish incoming replies from unsolicited connections.
- [ ] Project-scoped bounded summary, chat links, coverage and first-seen filter. No per-event remote writes. UI and agent access use the same query.
- [ ] Test real launches, callback and UI, verify docs, review and validate on staging. No firewall changes.

## Lifecycle checks (level 2)

| Event | Decision and observable result |
|---|---|
| First reading, interface change or reset | Start a new baseline, leave the interval absent. Two comparable readings can produce a real zero. |
| Agent starts without opt-in, or with a proxy | Leave networking alone. Only an opted-in start can attach a relay. |
| Relay start failure or exit | Mark incomplete coverage, clean up with the agent. Sessions must never share relays. |
| Sample flush or retry | Swap counters under collector lock. Replaying a chunk replaces the same expiring entry. Separate chunks commute. |
| Late upload after setting removed | Skip destination storage. Preserve byte samples. Previously accepted observations expire independently. |
| No matching project access | Refuse before reading. Ignore malformed rows and report partial results. |

Bound the project query to 100 newest uploads (25 workspace-hours at default 15-minute cadence), at most 64 destinations per upload. Explicitly signal truncation. No enforcement or production deployment in this change.
