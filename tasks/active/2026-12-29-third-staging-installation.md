# Add a third staging installation and prefer Google compute

## Problem

The shared staging queues need another independently reserved installation. Agents should use
Google Cloud for ordinary VM tests while retaining explicit provider-specific tests. Installation
ownership, cloud consent and billing remain owner actions; this task must not change production.

## Preflight and research

Classification: infrastructure, cross-component, security-sensitive and documentation changes.
The existing service CLI is registry-driven, but its help, config tests and MP4 tooling assume
exactly two staging names. A fresh installer uses generated resource names; the agent-facing
alias does not require the legacy secondary-installation/GitHub deployment registry.

Read-only inspection confirms that both existing installation pools use only Hetzner, while the
working test accounts use personal GCP connections. One already ranks GCP before Hetzner and the
other offers GCP alone. Pool precedence is project, user, installation; stale empty higher-scope
pools remain authoritative. Google infrastructure OAuth is separate from a compute connection.
The complete owner action/cost handoff is kept privately in the project Library, not in Git.

Coordinator scope decision: shared/platform GCP fallback is deferred. Make ordinary tests use
the intended personal test accounts; the primary account's GCP-only pool edit requires a later
explicit go. The second account is already GCP-only, but its live proof must wait until the
coordinator says the ongoing machine test is finished. Do not repair unrelated stale pools.

Data flow: service owner enables staging mode → `requestJob` in installer `service/jobs.ts`
passes `stagingMode` through the builder into `installer-engine.ts` → secret configuration must
preserve the owner's application sign-in trust → the workload login and smoke suite can sign in.
The engine currently preserves that trust only for adopted installations, so a fresh staging
installation loses it on its next deploy. Cover fresh staging, ordinary fresh install and adoption.

Verification depth: behavioral engine tests and a bounded state table suffice. No new concurrent
writer, queue algorithm or IAM trust model is introduced. Existing configuration validation and
secret operations remain the owners. Missing trust stays missing; ordinary production behavior
stays unchanged. Configuration tests must accept a third fixture without accepting production.

| Installation configuration | Owner trust when no value supplied   | Behavioral engine evidence       |
| -------------------------- | ------------------------------------ | -------------------------------- |
| Fresh, ordinary mode       | Disable unspecified trust            | Existing normal-install control  |
| Fresh, staging mode        | Preserve existing trust, create none | New regression; fails before fix |
| Adopted                    | Preserve existing trust, create none | Existing adoption control        |

The owner authorizes domain, installer, Google IAM/connection and sign-in setup. Agents change no
Cloudflare zones, tokens, gateways or billing, create no Google projects/credentials and decrypt
no provider credentials. All existing-installation settings changes require coordinator approval;
normal queue turns remain mandatory and must respect ongoing machine tests. No force pushes or
merge without a final coordinator approval. No secrets, account identifiers, raw logs or customer
domains belong in this task, commits or the PR.

## Implementation

- [x] Read the previous assessment/chat and staging knowledge decision; verify current state.
- [x] Deliver the private owner clicks and bounded cost report to the coordinator promptly.
- [x] Generalize service CLI/config tests to the registered installation set; cover a third fixture.
- [x] Read staging MP4 installation names from the registry; reject unregistered names.
- [x] Preserve owner-set sign-in trust on fresh staging-mode deploys, with discriminating tests.
- [x] Update concise staging guidance and the full reference, including GCP pool/identity selection.
- [x] Coordinate with the separate workload-identity smoke/authentication change and use its contract (PR #3389).
- [ ] Add the actual third registry entry and smoke target only after its domain/service exist.
- [x] Run focused tests, relevant quality gates and local specialist reviews.
- [x] Open one support PR, with all pending owner/runtime gates accurately recorded (#3390).

Remaining work includes final CI and the explicit owner/runtime gates. No real third service has
been registered yet, no staging settings have changed, and no test resources exist. Workload-identity
smoke from #3389 and proof tooling from #3388 are integrated through normal merges of main.

Sonar identified the existing receipt gate's multi-line fenced-code regex as a backtracking
performance issue. The proof PR's owner handed that line to this PR. Replace it with a single
pass over lines, remembering the fence marker/minimum width; hide unmatched fences to the end.
Ordinary Markdown fences with longer matching closers must not hide valid evidence after them.
Tests exercise the real receipt validator: two longer-closer cases failed before the change;
unclosed, mismatched and trailing-text closer controls reject example-only evidence.

## Local validation

- Repository lint: 22 tasks passed; one existing web hook warning. Typecheck: 36 tasks passed.
- Initial support candidate: repository tests 39 tasks passed. API: 1,300 files and 20,801 tests
  passed, with existing skips.
- Repository build: 18 tasks passed, including the updated public sign-in guide.
- Engine: 93 tests passed. Service CLI: 21 passed. Focused quality: 32 passed, one existing skip.
- After the isolated fence-parser change: focused quality 39 passed, one existing skip; ESLint passed.
- After integrating main with #3389: engine 94 passed, service CLI 23 passed, and all eight native
  smoke-auth cases passed. The other quality suites passed with one existing skip; deploy typecheck,
  instruction context budget and runtime-state checks passed. The merge required no manual resolution.
- After integrating #3388: 149 proof, receipt and CI-classifier checks passed with one existing skip;
  ESLint, instruction context budget and runtime-state checks passed. Manual resolutions preserve
  the upstream proof/reuse rules, registry-derived names and linear fence handling.
- Deployment hardening: 73 passed, including the real shell trust preservation/deletion controls.
- The new fresh-staging trust regression failed before the fix. The third-name video scenario
  failed with each original two-name consumer separately, then passed with the changes restored.
- Deploy TypeScript, changed-file ESLint, secret-readback, context budget, formatting, preflight
  and specialist-review evidence checks passed. All local reviewers completed; documentation
  findings were corrected and reviewed again. The full task remains incomplete pending live proof.

## Acceptance criteria

- Registered installations resolve independently; no fixed two-name assertion blocks the third.
- MP4 producer/receipt validation accepts registered staging names and rejects unknown names.
- A fresh staging-mode engine deploy retains an owner's sign-in trust. Missing trust does not
  create a new trust value; normal installation and adopted-installation controls still pass.
- The staging registry contains only actual owner-provisioned addresses, never guessed addresses.
- Workload-identity smoke uses the intended test identity and cleans up the server session.
- After owner setup: third-install status → reserve → deploy with wait → smoke → release succeeds;
  workload sign-in succeeds; a GCP VM provisions, heartbeats, returns a chat reply and is deleted;
  Instant replies and is deleted; the same bounded GCP proof runs on both existing installations.
- Every test chat/workspace/VM is counted and removed, with absence confirmed and annotated MP4 proof.
- Local checks/reviews and CI pass; coordinator receives checks summary and approves before merge.

## References

- `.claude/rules/13-staging-verification.md` and its full reference
- `scripts/deploy/staging-services.json`, `staging-service.mjs`
- `scripts/deploy/installer-engine.ts`, `apps/installer/src/service/jobs.ts`
- `scripts/quality/check-staging-video.ts`, `prepare-staging-video.ts`
- Public installer, Google Cloud, compute-pool and agent-sign-in guides
