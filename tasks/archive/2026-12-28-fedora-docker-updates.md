# Update Docker on own Fedora machines

## Closed on 1 January 2027

Merged as #3333 (https://github.com/raphaeltm/simple-agent-manager/pull/3333) and released in v2026.12.31. The change passed on a real Fedora 44 machine with SELinux
enforcing. Boxes still open below were not ticked in this file; the evidence is in the pull request.
The owner confirmed closing it.

## Problem

Extend the own-machine Docker Update button to Fedora using dnf5, preserving the owner’s
repositories, signature policy, excludes and version locks. The parent own-machine update and
lock changes are merged; keep only Fedora updater work relative to current main.

## Research

- `hostTools` in `internal/machine/host_tools.go` is the package-manager seam. The existing
  `tool_update.go` owns request consumption, systemd isolation, chat admission and restart recovery.
- Docker currently documents Fedora 43, 44 and 45. A real Fedora 43 container has dnf5 5.2.18.0.
- Fedora’s engine packages include moby-engine, docker-cli, moby-filesystem and
  moby-engine-rootless-extras; containerd and runc are separate packages.
- Dnf5 `upgrade --store` downloads before publishing its structured transaction. Replay creates
  stored repositories. Prefer native confirmation with validation before answering it: the same
  process then downloads/installs its resolved transaction, avoiding a solver race.
- Installation accepts Linux generically. Scope here is dnf5 on current Fedora; dnf4 remains
  unsupported and must be documented rather than silently treated as dnf5.
- Package operations run once per owner update; heartbeat reporting uses read-only inventory
  queries. No API, lifecycle, migration or new dependency is required.

## Checklist and acceptance

- [x] Choose apt/dnf5 from installed package ownership and tools, never distribution names.
- [x] Fixed RPM allowlist for Docker CE and Fedora Moby, matched to responding Docker version.
- [x] Reject unfinished transactions and unknown history state without changing packages.
- [x] Parse native English dnf5 plan strictly; refuse outside packages/removal/downgrade/unknown rows.
- [x] Download after validating trial; compare final cached transaction exactly before confirmation.
- [x] Preserve native version locks, excludes, repositories and signature policy; no shell or
      untrusted command arguments. Installation ignores cancellation after confirmation.
- [x] Recorded real dnf5 fixtures; tests for every refusal, each guard removed once to prove failure.
- [x] Update Fedora guide and web manual-update text (parent explicitly delegated this text).
- [x] Draft PR and push updates; Go/security/constitution/test/UI reviews passed.
- [x] Final documentation-sync and task-completion review after integrated changes: no implementation
      gaps; completion review retains explicit release gates below.
- [ ] Real staging Fedora update with older Docker and open chat, one refusal changing nothing,
      real second factor aged for the full required day, and a machine-locked signed update with
      the lock still on afterward; annotated Library MP4. Delete the disposable machine the same day.
- [x] Parent merges received; own-only port on main and optional machine-lock integration retained.
- [ ] Full CI/CodeRabbit, final live proof, merge/main CI.

## References

## Verification depth and transition contract

The Fedora path reuses the existing update request/lifecycle and the compiled `docker` tool name.
Package selection and native confirmation are checked through recorded-output, real-process and
native-package-manager tests. The confirmation/cancellation interleavings are finite and serialized
by `dnfConfirmation.mu`; use a level-2 transition table rather than claim a formal verification.
No TLA+/TLC run is claimed. Parent lifecycle and passkey-lock protocols remain their owners' scope.

| State/event                              | Guard and state owner                                                | Result and regression                                                                               |
| ---------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Trial plan arrives                       | Whole plan passes strict parser/allowlist before fixed answer        | Other packages/actions/unknown output refuse before download; per-refusal tests and mutations       |
| Download completes; cached plan arrives  | Every action/name/architecture/version/source matches the trial      | Any drift refuses before installation; exact-plan refusal tests                                     |
| Cancellation before or during validation | Context checked before and after validation under confirmation mutex | No affirmative answer; cancellation-before-confirmation and during-check tests                      |
| Cancellation races approval              | Approval transition and cancellation callback share mutex            | Only an approved install is protected; real child-process tests cover both modes                    |
| Cancellation after download approval     | Callback also checks download-only mode                              | Download process is killed; real process cancellation control                                       |
| Cancellation after install approval      | Callback observes approved installation                              | Installation finishes and Docker is checked with independent timeout; real process and health tests |
| Later prompt/output after first answer   | Input closed after one fixed answer; no global yes                   | Later prompt receives EOF; split-prompt and late-prompt process tests                               |

Assumptions: the owner's installed dnf5 executable and package-manager configuration are trusted;
its English transaction format matches a recognized grammar. Unknown formats fail closed. The
mutex is the atomic boundary; parsing/validation does no blocking external I/O. Package-manager
behavior, daemon recovery and machine restart still require the real staging proof below.

## Integration after the parent merge

Parent #3324 was squash-merged as `a07309d72bd172270bf0f95871677fa67def2df7`.
Ported only the 16 Fedora files from the last integrated parent base onto current main, on
`sam/fedora-dnf-updates-main`, preserving the old branch without a forced rewrite. The optional
passkey-lock PR #3332 merged as `e4f09e195a5a51b17a615aa3eb9deabcf98ab198`; integrated current main
without rewriting published history. Fedora remains behind the same `takeToolUpdate`/`openLock`
path and preserves `keepsLock`. This task adds no migration or tool name. The inherited chat-scroll
audit timing fix also comes from #3332; no separate workaround or retry was added here.
Later main integration includes the Mac tool-check implementation. Its `mac` checks and the Fedora
`confirmDNF` hook both remain on `hostTools`; the Linux updater and Mac reporting keep their own
dispatch paths. The only conflict was those neighboring struct fields.

## Implementation notes

- `TestDNF*` passes with the race detector. Real child-process tests prove cancellation kills
  downloads after confirmation but cannot kill confirmed installation; later prompts receive EOF.
- Initial security/Go reviews found default-dnf4 lock bypass, unbounded downloads, missing names
  for forbidden actions, multi-version Latest reporting and unbounded post-install Docker probe.
  All addressed in code; final delta reviews remain pending.
- Real image checks: Fedora 43 uses dnf5 5.2.18.0; Fedora 44 and 45 use dnf5 5.4.6.0.
- Recorded fixtures are sanitized package tables only, with provenance in testdata/dnf5-fixtures.md.
- PR: https://github.com/raphaeltm/simple-agent-manager/pull/3333 (supersedes draft #3323)
- Native production updater tests in a disposable Fedora 43 container passed: real Moby RPM upgrade
  28.4.0 → 29.9.3; versionlock leaves 28.4.0 unchanged; excludes return `held` with no changes;
  disconnected network returns `sources_unreachable` despite cached metadata, with no changes.
  Only the Docker daemon answer is stubbed to the installed RPM version; all inventory/history,
  repository refresh, native confirmations, downloads and installation use the production path.
- Removed 22 guards independently; their targeted tests failed behaviorally, then code was restored:
  default manager; unique/matching engine; unfinished history; package allowlist; forbidden actions;
  exact final plan; summary counts; unknown rows; replacement identity; version grammar; downgrade
  option; metadata refresh; unavailable-source refusal; signature-bypass prevention; health deadline;
  output budget; cancellation before approval; validation before answering; installation protection;
  download cancellation; one shared preparation deadline across package-manager selection.
  Process tests use real child processes and pipes.
- `go test ./internal/machine`, `go vet ./internal/machine`, dnf race tests, www build/typecheck/lint and
  internal links passed. Whole Go module tests passed with `CODEX_HOME` unset. Native staging button,
  chat recovery and genuine second-factor proof still pending; container tests do not replace them.
- Integrated parent branch `885c37e40`: query failures preserve the previous report; package fixes
  with unchanged upstream versions report the RPM release. Native Docker CE upgrade on Fedora 45
  (dnf5 5.4.6.0) passed, 29.10.0 → 29.10.2. Added its real transaction fixture.
- Final architecture docs describe dnf5's native confirmation and unchanged signature/lock policy.
  Web failure instructions now work with either package manager. Playwright passed on desktop and
  mobile, with 200+ character names, special characters, both themes and package-manager failure states.
  Reviewed all four cropped screenshots: no clipping, overflow or readability issues; Library copies
  are under `/pr-evidence/3323/`. UI rubric: hierarchy 4, clarity 4, mobile 4, accessibility 4,
  consistency 5. Chose neutral copy over distribution-specific command examples or an extra link;
  existing components/layout remain suitable.
- Broad Go tests exposed pre-existing snapshot fixture contamination by the agent's `CODEX_HOME`.
  Full module rerun without `CODEX_HOME` passed; no snapshot implementation was changed.
- Final Go review found that synchronously forwarding dnf output to the journal could block the
  confirmation mutex and defeat bounded output draining. Removed the forwarding rather than adding
  an asynchronous sink. Dnf's native logs remain local; guide and shared failure guidance now point
  there. Go re-review and race tests pass. No installation timeout was introduced.
- The initial GitHub-runner fixture proposal was not used. Live proof uses one explicitly authorized
  disposable Fedora Cloud server, deleted the same UTC day, and never weakens second-factor aging.
- Integrated parent `47a703a63`, preserving its factor/session checks and corrected chat-resumption
  documentation. Fedora now shares the parent's preparation deadline across inventory, history and
  both confirmations, and uses the canonical bounded Docker health probe after installation. New
  deadline regression and all 22 guard mutations pass their expected checks. Go/security delta
  re-reviews pass; the lifecycle remains inherited without independent changes.

- Current PR Sonar inspection identified six maintainability findings despite a green quality
  gate. Shared constants keep the same compiled package/command values, the command-scoped
  prompt writer receives only its cancellation check, and the byte-wise confirmation test has
  a separate case helper. Go and security delta reviews pass, as do focused race tests and vet.
  Removing each cancellation check separately makes its behavioral regression fail; restoring
  both returns it to green. These changes do not alter the lifecycle or package-manager policy.

- https://docs.docker.com/engine/install/fedora/
- https://dnf5.readthedocs.io/en/latest/commands/upgrade.8.html
- https://dnf5.readthedocs.io/en/latest/commands/replay.8.html
- https://dnf5.readthedocs.io/en/latest/commands/versionlock.8.html
- https://dnf5.readthedocs.io/en/latest/commands/history.8.html
- https://packages.fedoraproject.org/pkgs/moby-engine/

## Current-main refresh after the SELinux prerequisite

- The original `b3134b63d` live proof on 2026-12-29 used native Fedora 44/dnf5 5.4.10.0.
  The actual Update button, genuine aged TOTP and machine passkey upgraded Docker 29.3.0 →
  29.10.2. Only `docker-cli`, `moby-engine` and `moby-filesystem` changed; the machine lock
  remained on. An unsigned request changed nothing. The Library video was explicitly partial:
  the chat failed to start under enforcing SELinux, so full updater/chat acceptance was not met.
- Prerequisite #3363 merged on 2026-12-30 as `1969e5da496c1e7b4bb10b8e335e2fbabc90f9cb`.
  Its exact-head native enforcing Fedora whole-host suite, four precise privileged-start refusals,
  real own-machine chat, image build and independently checked Compose published page passed.
  Ubuntu's whole real-Docker control also passed. All source reviews, current-head CI and the
  downloaded/reviewed annotated MP4 passed before merge. The sole rented server was deleted at
  06:01:52 UTC with aggregate task-labelled instances remaining zero; fixtures and sign-in session
  were removed and staging released. This prerequisite proof does not replace this updater's
  button/update/same-chat acceptance.
- Refreshed #3333 onto that current main without rewriting public history. Only two documentation
  conflicts needed resolution: preserve the new Mac Docker controls and lifecycle text alongside
  Fedora's fixed dnf5 commands, version-lock/signature policy and native-log guidance. Updater Go
  code auto-merged; no independent API, update lifecycle or migration change was added.
- Remaining: fresh combined-head tests and Go/security integration reviews, full CI, and one
  parent-coordinated real older-Docker update while a chat is open, including its return afterward,
  genuine aged second factor, machine-lock signature and unchanged-package refusal. The old partial
  video and the prerequisite's successful chat are not counted as that final proof. No new rental
  is authorized by this task note.

## Review corrections before the final rental

CodeRabbit's 2026-12-30 review of `1b47a7d` identified two valid issues before any new server
was created: dnf's `tsflags=test` could return success without installing the planned RPMs,
and native versionlocks could be described as current rather than held. The staging hold was
released immediately; its smoke and read-only aged-factor preflight sessions had already been
revoked and verified absent. No new proof server or account-factor change occurred.

The updater now checks every planned installed/upgraded Docker RPM's full epoch, version,
release and architecture after the native process finishes. This read-only verification has its
own bounded context and survives cancellation of the preparation request; it never interrupts
installation. Unrelated legacy RPM metadata cannot satisfy a Docker tuple. Native versionlock
listing is checked before any download, and matching installed Docker package names report held.
Range and exclusion-only rules are conservatively treated as holds; only literal, `*` and `?`
name patterns are interpreted. Unknown formats and other pattern syntax stop the update.

Regression tests were first run against the missing guards: eight installed-plan failures plus
the independent-deadline check, and thirteen lock/inspection failures, all failed as expected.
After the guards, the focused suite passes. Safe journal diagnostics use only fixed phase,
reason and result words, never native errors or output. The new native versionlock fixture is
recorded from Fedora 43's actual dnf5 executable. Fresh native controls, full CI, review of this
correction and a new combined-head live update/chat/refusal recording remain required before merge.
