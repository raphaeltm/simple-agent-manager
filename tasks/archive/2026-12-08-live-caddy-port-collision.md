# Live Caddy fixture port collision

## Context and preflight

Follow-up to #3068: main run 48053435478, job 147433306640 failed in
mail-collector.live.test.ts waiting for Caddy's internal CA. Logs show Caddy
configured only an HTTP listener (port 36219), so no CA was generated.
`caddyBoxEnv` closes each ephemeral listener before allocating the next setting;
the kernel may return the same port for HTTP and HTTPS. Introduced in #2906.
Coordinator requested a separate root fix, forced collision regression, and
before/after evidence. #3035 does not cover this harness.

Classification: test-only cross-component-change (live harness → Caddy env).
No product or public interface changes, external API changes, secrets, or
deployment configuration changes. No documentation/spec updates needed.
Principles X/XI/XII: use existing net listeners; no sleeps, retries or timeout
changes. Reserve all ports together until allocation finishes. Staging cannot
exercise a local test fixture; verify with controlled allocation and real sockets.

## Checklist

- [x] Reproduce reissued HTTP/HTTPS ports through real caddyBoxEnv entry.
- [x] Keep all temporary listeners open until every box port is allocated.
- [x] Cover uniqueness, listen-address formatting, release, and allocation failure cleanup.
- [x] Record before/after repetition and real socket/live evidence.
- [x] Run local checks and specialist/completion review.
- [x] Ready CI and CodeRabbit request/reconciliation.
- [x] Merge and monitor main/deployment separately from #3068.

## Acceptance

Every caddyBoxEnv port is distinct even when the allocator immediately reuses
released ports. Every reservation is released on success and failure. Regression
fails before and passes after without changed timeouts or skipped coverage.

## Evidence

- Controlled lowest-free allocator, before: **10/10 isolated runs failed**,
  uniqueness 1 versus 12. Initial spy setup failure was corrected before counting.
- After: **50/50 isolated runs, 150/150 tests passed**, including forced reuse,
  allocation-error cleanup, real socket rebinding and listen-address formatting.
- Real Caddy mail-collector file: **10/10 tests passed**, 92.18 seconds (first image
  build/pull included). No tests skipped.
- Local test-engineer independently passed 3/3 tests, no blockers. Completion
  validator passed implementation/coverage checks A-F, pending release evidence.
- PR: https://github.com/raphaeltm/simple-agent-manager/pull/3071 (draft).
- Real Caddy forced HTTP/HTTPS alias: **1/1 reproduced** identical HTTP-only/no-CA
  failure after existing 120-second wait (121,159 ms). No timeout changed.
- Root lint 23/23, typecheck 38/38 and build 19/19 tasks passed; direct ESLint
  and live TypeScript checks passed.
- First broad run omitted documented metadata-proxy npm install (gaxios missing),
  and two unrelated GCP shell tests exceeded 5 seconds during concurrent image
  build/50-loop load. Installed documented prerequisite; standalone full suite **74/74 files, 1,348 tests passed, 6 existing skips**, 67.53s.
  No skips or timeout changes introduced.

### Sonar follow-through

Sonar S9382 flagged the sequential await loop. Allocate listeners concurrently,
wait for **all** bind outcomes before cleanup, then preserve the first failure.
The failure regression now holds the last bind ready callback after another
fails; zero listeners close before release, and all 12 close afterwards.
Final allocator passed a fresh **50/50 isolated runs (150 tests)** and real Caddy
mail-collector **10/10 tests**, 9.68 seconds with cached image. Direct ESLint and
live TypeScript checks passed. Test-engineer re-review independently passed 3/3,
no blockers. Codex's earlier-head review had no findings; final-head pending.
CodeRabbit trusted readiness/label workflows failed startup; bot said reviews
are disabled. No retrigger. Full CI remains pending runner assignment.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3071 merged on 2026-12-08 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 2 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3071's description and comments, not re-run here.
