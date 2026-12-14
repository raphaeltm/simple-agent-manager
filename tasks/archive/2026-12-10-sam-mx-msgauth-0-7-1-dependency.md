# Original #3086: sam-mx go-msgauth 0.7.1

## Scope and preflight

Assigned original dependency maintenance, serially after #3085 complete. Preserve original branch/history; no force push, replacement PR, manual production deploy or weakened gates.

Classification: external-api-change, cross-component-change, security-sensitive-change. Preflight completed before tests/code edits. Official upstream comparison https://github.com/emersion/go-msgauth/compare/v0.7.0...v0.7.1 and downloaded checksum-verified module sources reviewed. The new Go minimum 1.23 is below pinned Go1.26.11. The module fixes folded-header parsing complexity, exact RSA bit length and case-insensitive identifier/domain comparison; authres formatting is not used by sam-mx. Existing x/crypto0.59.0 exceeds the module's minimum0.37.0. No runtime flags or public contracts change; no configuration/docs migration required.

Data flow: real SMTP DATA in deploy/selfhost/sam-mx/session.go calls Authenticate in auth.go, which invokes dkim.VerifyWithOptions and strict alignment/recipient/date/replay checks; gateway.go forwards the authenticated message to the HTTP API. Existing receiver_test.go exercises real TCP SMTP, a DNS boundary fixture and real HTTP gateway. No cloud-init, VM agent, DNS/TLS provisioning or container privilege change; fresh VM gate does not match these changed paths. Normal leased cloud staging regression is separate from local actual sam-mx runtime verification.

## Research findings and implementation checklist

- [x] Reconcile original PR/ownership, all382 associations across8pages, exact URL/full branch owners, queued/delegated duplicates, feedback/thread/file/commit pages. Associate original; no holds/conflicts.
- [x] Merge current main normally to retain original history and prior supported Alpine/package fixes.
- [x] Inspect checksum-verified upstream diff and Go compatibility; preserve exact module update and existing pins.
- [x] Add actual SMTP-to-gateway regression for identifier domain casing, with unrelated-domain rejection control; prove old module fails the changed behavior.
- [x] Run module race tests, vet, module verification, Docker build and relevant runtime/SMTP checks. Review effective module graph/diff for drift.
- [x] Independent local Go/security and task-completion review complete, findings addressed; durable review table.
- [x] Request CodeRabbit once at material readiness, record outcome; current full final-head CI passes.
- [x] Normal leased staging deploy, exact commit, smoke/browser/observability and cleanup complete.
- [x] Fresh full release/ownership/feedback reconciliation, normal original merge, observe actual automatic release/basic smoke.

## Acceptance criteria

- Actual SMTP delivery accepts a correctly signed message whose i= domain differs only in case from d=, and the gateway receives authenticated sender/recipient and signed content.
- An unrelated i= domain cannot authenticate and produces permanent SMTP rejection with zero gateway calls; existing spoofing/replay/tempfail tests remain green.
- Only module pins, relevant regression test and this task differ from current main. No privilege, security, peer, staging or review gate weakens.
- Relevant local, independent reviews, hosted CI and normal staging gates pass before merge; actual release distinguished from merge.

## Evidence

Research sources stored locally in /tmp/3086-upstream.diff and checksum-verified /go/pkg/mod modules. Full CI/staging/review/release evidence will be recorded in PR body, the durable source of truth.

Local verification: new real SMTP regression passes0.7.1; alternate temporary modfile pinned0.7.0 fails only mixed-case i= domain acceptance, while lowercase/control cases pass. Go1.26.11 module race suite, vet and module verification exit0. Docker build succeeds; image sha256:9cf5e6e6a233632f0cf1c37c12054d1790aa91fcf2c2b08ba262225f8c391e2b retains USER7102:7102. Actual image SMTP transport smoke uses explicit loopback trust (not DKIM proof), validates outside-recipient550/acceptedDATA250, real HTTP gateway path/auth/sender/recipient/content, UID7102, onlyNET_BIND_SERVICE and NoNewPrivs1; container/gateway cleaned in finally. Exploratory smoke script first omitted EHLO then used case-sensitive dictionary header lookup; both fixture errors corrected without production edits. Real DKIM proof is the separate actual SMTP Go harness regression and existing auth suite.

Independent local msgauth_specialist Go/security review PASS, no findings; msgauth_completion local A/B/C/F PASS, D/E N/A, no missing implementation/tests. Reviewers explicitly preserve pending lifecycle gates; no whole-task completion or archive claim.

Candidate dceb53d9 full CI48457408847 completed with substantive jobs passing, PR Evidence alone failed literal-reference wording; corrected body passes actual local event-payload preflight/specialist validators. Sonar reported go:S3776 cognitive complexity28 in new regression; moved per-case assertions unchanged into a t.Helper helper, race/vet pass and old-module regression still fails only mixed-case. Both independent reviewers rechecked extraction and returned PASS. Final hosted scan must confirm closure.

Normal leased staging48457566321 failed API Worker upload with Cloudflare10021 startup CPU rejection. Direct CF deployment read confirms previous Worker version1efb272e-01b4-4330-a47a-d37754b980f7 still serves100%, health200; no candidate deployment success claimed. No Worker/package/lock diff against current main. Existing tracked startup-CPU task01M7KC60HV5F91246WSDVQPHMY documents identical intermittent rejection with passing same-code retries. One bounded normal staging retry after final test-only refactor is justified; no startup-limit/gate weakening or unrelated redesign. Successful exact candidate deploy/browser/cleanup still required.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3086 merged on 2026-12-10 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 3 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3086's description and comments, not re-run here.
