# Workspace traffic history and automatic audit

Raphaël authorized merge after review and green checks on December 28. Validate on staging and coordinate a separate short Mac check. Provide reviewed desktop and mobile captures and a narrated staging MP4 covering the terminal and UI.

## Findings and preflight

Cross-component, public surface, security-sensitive, UI. Node sysinfo counts a host interface and cannot attribute it. ResourceHistory samples in the Go agent feed the workspace chunk callback, compressed R2 history and D1 rollups. SessionResourceHistoryDrawer and sessions_read read those projections. Existing collector retry and summary idempotency must survive, including older uploads. Native Mac chats have an OS user without a dedicated interface. Linux owned slots share their network with their Docker helper. Instant lacks resource history.

- [x] Sample Linux workspace interfaces once, handle resets and gaps, carry optional deltas through storage, timeline and agent reports.
- [x] Record by default without project setup. Count only successful HTTPS tunnels through a workspace-local helper. Preserve existing proxies. Never intercept TLS or log content. Exclude direct sockets and distinguish incoming replies from unsolicited connections.
- [x] Project-scoped bounded summary, chat links, coverage and first-seen filter. No per-event remote writes. UI and agent access use the same query.
- [x] Test real launches, callback and UI, verify docs and review. First staging pass covered 28be4d14d. No firewall changes.
- [x] Verified automatic reporting on staging2 at bac5832b3. A fresh GCP chat with zero project variables uploaded 23 samples, four HTTPS destinations and a preview request on port 4333. See PR #3330 for the walkthrough.

- [x] Coordinator verified seven native relay tests on macOS 27.3.1 arm64 with Node 24.24.0.
- [x] CodeRabbit review received on request. Confirmed the upload, coverage, alias, attribution, lookup and gateway findings with tests. No network enablement variable.
- [x] The real Worker accepts the last report while stopping, rejects writes with retired credentials and excludes reports from long-lived storage. Verified 39 Worker tests and 63 API checks.
- [x] Verified the embedded relay changes the release identity. All 55 release workflow tests and 62 build, lint and type-check tasks passed. The independent completion review passed all six checks. Final staging evidence and CI are tracked on [PR #3330](https://github.com/raphaeltm/simple-agent-manager/pull/3330).

## Lifecycle checks

| Event | Decision and observable result |
|---|---|
| First reading, interface change or reset | Start a new baseline, leave the interval absent. Two comparable readings can produce a real zero. |
| Project agent starts | Attach automatically when the control plane supports auditing and a collector is present. Preserve existing proxies. |
| Relay start failure or exit | Mark incomplete coverage, clean up with the agent. Sessions must never share relays. |
| Sample flush or retry | Swap counters under collector lock. Replaying a chunk replaces the same expiring entry. Separate chunks commute. |
| Late upload | Reject expired observations and keep accepted observations separate from byte samples. |
| API rollback or KV outage | Old callbacks receive no destinations. Retry audits independently, prioritizing resources under disk pressure. |
| Two chats or restored tab | Bind the source at relay creation, verify chat links against workspace and project, omit unverifiable links. |
| Relay shutdown | Wait within the final upload budget. A timeout marks partial coverage and late counters cannot change the finished batch. |
| Legacy preview proxy | Require a matching deployed agent version before forwarding country. |
| Thinned or missing samples | Use measured duration and complete rollup totals, mark gaps. |
| No matching project access | Refuse before reading. Ignore malformed rows and report partial results. |

Bound the project query to 100 newest uploads (25 workspace-hours at default 15-minute cadence), 64 destinations per upload by default (128 maximum). Explicitly signal truncation. No enforcement or production deployment in this change.


### Bounded relay check

TLC explored 34 distinct states for two active chats. Allowing an early finish with Broken = TRUE violates NoSilentLoss. Race tests verify live tunnel bytes, a stalled reader and restored tabs. The model covers ordering only.

```tla
---- MODULE Relay ----
EXTENDS FiniteSets
CONSTANT Broken
VARIABLES launched, drained, state, saved
vars == <<launched, drained, state, saved>>
Chats == {"A","B"}
Init == /\ launched = {} /\ drained = {} /\ state = "open" /\ saved = {}
Launch(c) == /\ state = "open" /\ c \notin launched
             /\ launched' = launched \cup {c} /\ UNCHANGED <<drained, state, saved>>
Drain(c) == /\ c \in launched \ drained
            /\ drained' = drained \cup {c} /\ UNCHANGED <<launched, state, saved>>
Close == /\ state = "open" /\ state' = "closing" /\ UNCHANGED <<launched, drained, saved>>
Finish == /\ state = "closing" /\ (Broken \/ drained = launched)
          /\ state' = "complete" /\ saved' = drained /\ UNCHANGED <<launched, drained>>
Timeout == /\ state = "closing" /\ drained # launched
           /\ state' = "truncated" /\ saved' = drained /\ UNCHANGED <<launched, drained>>
Next == Close \/ Finish \/ Timeout \/ \E c \in Chats: Launch(c) \/ Drain(c)
Spec == Init /\ [][Next]_vars /\ WF_vars(Close) /\ WF_vars(Finish \/ Timeout)
NoSilentLoss == state = "complete" => saved = launched
Done == <> (state \in {"complete","truncated"})
====

CONSTANT Broken = FALSE
SPECIFICATION Spec
CHECK_DEADLOCK FALSE
INVARIANT NoSilentLoss
PROPERTY Done
```
