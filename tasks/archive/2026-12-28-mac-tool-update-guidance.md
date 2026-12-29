# macOS and Xcode: show updates and explain how to install them

Parent work: #3324 / sam/own-machine-tool-updates. Research and decision: SAM idea 01MAWZZXE0QQ6VTVH3CXAMGEBX, related to 01MAWEKHEH6XPMSYAZR5Q3DY4H.

## Decision and scope

The owner chose SHOW AND EXPLAIN: no macOS/Xcode download/install button and never ask for, store or use Mac or Apple Account credentials. Show target versions and precise owner instructions; organization device management is an alternative. iOS builds require full Xcode; Docker is not required on a Mac. No launchd update job or database migration is needed. No Mac rental or GitHub Mac without price approval through the parent. Do not merge before the parent clears its squash merge; replay only this task's commits on main afterward.

## Preflight

Classes: cross-component-change, business-logic-change, public-surface-change, security-sensitive-change, ui-change, docs-sync-change. Existing Mac reporting reads sw_vers and selected Xcode version.plist without executing Xcode as root. The toolKeeper runs at most once per ten minutes under a 30-second report context; fields cross the existing token report into machine_enrollments.tools_json (no new storage), readMachineTools and MachineTools. New Apple reads must not block enrollment/connection refresh or claim success after a failed scan. Existing update registry and required second factor stay unchanged.

Research: Apple's softwareupdate --list offers macOS/CLT updates and restart/size metadata; full Xcode is separate. Apple-silicon install authorization requires volume ownership; root alone does not provide it. FileVault may need a local unlock after restart. Existing automatic updates may prompt and cannot be treated as install-now. Apple sources in the research idea; verify live local man output on an approved test Mac. Never fetch protected account data. Never execute an owner-selected app as root.

UI variants: (1) longer inline instructions per row; (2) short status per row with an accessible details disclosure for exact steps; (3) separate Mac maintenance panel. Choose (2): preserves the existing tools pane, keeps target versions scannable on a phone, and puts detailed owner actions beside the correct tool. No new mutation or query surface.

## Checklist

- [x] Research and coordinator decision handoff
- [x] Notify coordinator before additive shared report/API changes
- [x] Fast-forward to parent candidate 47a703a63
- [x] Read-only Mac report in its own file; bounded discovery and clear unknown states
- [x] Installed and offered macOS versions, restart requirement and FileVault state
- [x] Full Xcode published version and minimum OS from Apple; distinguish CLT and absent/unselected Xcode
- [x] Carry additive validated observations through existing report storage and shared types
- [x] Exact manual steps, trust explanation and management alternative in existing machine tools pane; never show Mac update controls
- [x] Unit and cross-boundary tests; Darwin cross-build
- [x] Mobile/desktop and both-theme Playwright evidence; docs sync
- [x] Security-auditor, go-specialist and applicable local /do reviews
- [x] Coordinator relayed approval for one shared 24-hour Mac and accepted the bounded test plan; coordinator controls rental and handoff, subject to stock
- [x] Real service/staging verification and mobile/desktop recording on that shared Mac
- [x] Annotated Library MP4 publication and downloaded-copy verification
- [x] Parent and machine-lock squash merges cleared; replay only this task's commits on current main
- [x] Final CI, task-completion review and trusted CodeRabbit gates

## Acceptance

Mac owner can see what to update and how, without SAM receiving account credentials or changing owner files. A failed/unsupported scan is visibly unknown, not current. CLT never masquerades as Xcode. Missing Docker is never shown on a Mac. Linux reporting and update controls retain behavior. Existing authorization rejects macOS/Xcode update requests. No merge or spend without required coordination.

## Local validation checkpoint

Full Go machine/config tests and focused race tests pass; Darwin arm64 cross-build including the opt-in read-only live test passes. API route tests (64), web tools/Node tests (57), and final four Playwright cases (375/1280, both themes, owner disclosures/links and no Docker/update controls) pass. Root lint, typecheck and build pass. Full parallel tests hit twelve installer five-second timeouts; the serial installer run passed 853 tests, and the full web run passed 6,162 tests. The full serial root run reached its 15-minute limit without an API suite result; a bounded two-package retry is pending. Existing runtime-tunables failures are separately tracked. Security and Go review PASS; docs/constitution/test review PASS for local scope. Live Mac, staging MP4, CI and merge gates remain pending.

Readability follow-up: extracted cached-offer filtering and failure assertions, replaced nested UI expressions, and made props read-only after Sonar feedback. Go/UI reviews reconfirmed PASS; focused race/web tests and web typechecking pass; final four-case browser audit passes (33.6s). Full-root test completion, current-head automated analysis, live Mac/staging evidence, task-completion review and merge clearance remain gates.

## Machine-lock replay checkpoint

Replayed four own commits onto main `e4f09e195` after #3332 merged. The sole conflict was in `MachineTools.tsx`: preserved the machine-lock refusal gate, signing before second-factor confirmation, both component imports and the Apple read-only allowlist defense. Three patches were otherwise unchanged. The coordinator cleared proceeding independently of Fedora #3333; whichever PR merges second rebases.

On `58dc9913d`, root build/lint/typecheck, full Go machine/config tests, focused race tests and Darwin arm64 integration-test cross-build pass. API machine/tools/lock route tests pass 123; web tools/lock/Node tests pass 78. Fresh security, Go and UI reviews pass. The 14-case mobile/desktop browser audit passes in both themes, including Mac guidance, Linux second-factor confirmation and machine passkey flows; six current screenshots replaced their Library copies. Restored test dependencies and workspace package builds were refreshed before relying on results.

The full serial root run passed 6,193 web tests but failed two unrelated, unchanged tests; both files passed all 26 tests in isolation. The remaining package run then passed all 37 tasks, including 20,480 API tests (8 skipped). One full web run without concurrent build/lint/browser work passed all 472 files and 6,195 tests (158.82 seconds). All packages are covered across these split runs; the initial single root invocation was not green. Track the timing investigation in [the backlog](../backlog/2026-12-28-web-comment-reader-chat-stop-test-timing.md). No test checks or security gates were weakened.

Draft CI passed after the replay. Sonar's unchanged-main Darwin socket permission finding remains documented with an independent security review; the coordinator confirmed this check is optional. No socket permissions or scanner classifications were changed. No Mac has been rented or accessed by this task, and no actual Apple installation, sign-in or restart is planned for the read-only feature.

### Correctness scope

This replay reuses the unchanged machine-lock operation. The observer has one serial writer and mutex-protected publication/read boundaries. Its meaningful lifecycle orders can be enumerated; use this transition table and behavioral/race tests rather than introducing a TLA+ model for a read-only cache.

| Event                                | Required result                                                         | Existing verification                                           |
| ------------------------------------ | ----------------------------------------------------------------------- | --------------------------------------------------------------- |
| Service starts or stops              | Observer follows service cancellation; bounded attempts and tickers end | `TestMacObserverUsesServiceLifetimeAndStops`                    |
| Renewal during a blocked Apple probe | Read cached observations without waiting for Apple                      | `TestMacVersionReportNeverWaitsForAppleOrRunsXcode`             |
| One source fails                     | Explicit unknown/failed state; other sources still run                  | `TestMacChecksOnlyObserveAndFailIndependently`                  |
| Report reads overlap publication     | Coherent snapshot; published slices are not mutated                     | `TestMacObserverPublishesWhileReportsAreRead`, focused race run |
| An Apple row claims it can update    | No mutation control; server still rejects Apple update requests         | Web tools and API route tests                                   |

## First shared Mac verification

Replayed only this task's commits on main `0ad7da7ea` after #3337, with unchanged patches. On the approved shared Mac, the read-only integration test found a real output-stream difference: `softwareupdate --list` exits successfully but writes its no-update result to stderr. Commit `52da4d537` captures both streams through the same bounded writer. A subprocess regression failed before that fix and passed afterward; full machine/config race tests, Darwin cross-build, Go and security reviews pass.

The actual Mac reports macOS 27.3.1 with no offered update, FileVault off, selected Xcode 27.0, and Apple's published Xcode 27.3 requiring macOS 26.6. Both tools remain read-only. The Mac's own man page confirms the researched options, and the system update tool passes strict signature verification against Apple's trust anchor. No Apple account, OS/Xcode installation or Mac restart was used.

The candidate deployed to staging2, enrolled through the shipped installer in 13.2 seconds, and reported healthy heartbeats with the exact expected agent content release. Its background observations reached the existing report storage after the normal cache interval. After a SAM-only service restart, healthy heartbeats resumed and complete observations published after the normal interval. SAM was uninstalled, the test enrollment removed, and the clean Mac returned. Final owner-page/video verification remained pending.

Two browser findings keep the staging gate open. Both documented staging2 test accounts lack a GitHub connection, so global onboarding returns 403 even on an unchanged page; the coordinator identified the already-connected primary-staging account for the final run. The own-machine page also mounted a host-log viewer whose endpoints deliberately do not exist on own machines. At the coordinator's request, this PR stops mounting that viewer for user-owned machines, preserving the privacy boundary and managed-node logs. No new host-log endpoint is added.

The log regression uses the real hook with API/WebSocket boundaries: own Mac and Linux cases fail without the guard, while the managed-node positive control passes. All 81 related web tests, web typechecking and focused lint pass. The refreshed browser audit passes eight cases across both themes and mobile/desktop (the viewport describes are exercised under two project selections). Six Library screenshots were refreshed and reviewed; no clipping or readability regressions, and no host-log panel or connection. UI and security follow-up reviews pass. The clean primary-staging run, annotated MP4, task-completion review and final ready-PR checks remain required.

## Primary staging verification

Replayed seven own commits onto main `04d9942ec` after #3336; all patches remained identical and conflict-free. Bounded Go integration review, full machine/config race tests and the Darwin integration-test cross-build pass. Product candidate `79100b14a` deployed to primary staging. After the ordinary login rate-limit window reset, login, session and GitHub-connection checks returned 200. No second-factor setting was changed.

Fresh enrollment through the shipped installer completed in 14.7 seconds. The healthy heartbeat reported the exact expected agent release `071c2c6086f67cb2b24e0a9416aacc0225908f15`. Complete macOS/Xcode/FileVault observations arrived through the existing report path after the normal ten-minute interval. Standard staging smoke passed 12 tests, with one optional performance audit skipped.

The real owner page passed at 375px and 1280px: installed and published versions, native owner-step disclosures, exact Apple link targets, no Docker panel, no Mac update buttons and no host-log panel/WebSocket. Both runs observed zero page, console or API errors. The recording helper initially hid its own discovery target with a privacy mask; discovering the hidden target before explicitly asserting visibility corrected that helper without mocking the API or relaxing error assertions.

Live screenshot review caught incomplete mobile element captures: the file extended beyond the actual viewport and did not show the lower instructions. SAM and the first primary enrollment had already been removed, so one bounded fresh enrollment corrected the evidence. Native scrolling, explicit visibility and viewport-coordinate checks now prove the last Xcode step and Apple links are reachable. The corrected mobile/desktop run passes with zero page, console or API errors. The UI reviewer inspected top/lower mobile viewport captures and desktop captures and confirmed no clipping, overflow or privacy issue; rubric scores are all at least four. This corrected a recording-helper gap; no product CSS or assertion was weakened.

Final cleanup at 14:30 UTC uninstalled SAM, deleted only the test enrollment, verified all baseline checks, removed only this task's SSH key and revoked its ordinary test session. Parent keys, test sudoers and parent-owned test files were retained. Primary staging was released and the coordinator, the next Mac user and the queued staging peer were notified. No Apple install, restart, account credentials or second-factor changes occurred.

The task-completion review found no uncovered research or implementation requirements: checks A/B/D/E/F pass. Its remaining C warning concerns publication of the annotated Library MP4 and final PR gates. Those checks execute after this checkpoint and remain explicitly tracked in the PR; do not infer completion from the implementation checklist alone.

## Review follow-up: registration controls observation

CodeRabbit approved the candidate and raised two low-priority comments. Independent security and constitution reviews retained the fixed Apple lookup endpoint: the constitution-validator guidance permits external vendor API constants, and an arbitrary source override would expand the approved Apple-only trust boundary.

The observation-after-removal finding was valid. The service now starts its Mac observer only after accepted registration, cancels it on revocation, retains it during a transient outage, and waits for retired probe cleanup before starting a replacement. Renewal never waits for the worker. Service restart, including a persisted removal marker, cannot start discovery before SAM accepts registration. Owner files and installed service state remain intact.

Controlled registration-path tests cover acceptance, HTTP 401/410, persisted removal, service cancellation, transient failure and serial reacceptance. Removing only the revocation cancellation made the regression fail; restoring it passes. Full machine/config race tests pass (machine 45.573 seconds), and Darwin integration-test cross-compilation passes. Fresh Go/concurrency and security reviews pass. These lifecycle tests are controlled runtime evidence, not a native Mac revocation test; the Apple commands, transport, parsers and UI are unchanged from the completed real-Mac verification. No additional rental or access was used.

## CI fixture correction

The full ready CI run failed twice only in an unchanged legacy project-socket close-count test; all other jobs completed without failure. Its unchanged file passed seven cases locally, and the intermittent result is tracked in idea `01MAYPDMW197KSR63RZ4CP5V25`. The peer-lifetime explanation remains a hypothesis, not a proven production defect.

The fixture now retains and adopts its client inside the creating Durable Object I/O context, proves ping/pong before revocation, and observes the specific 4403 close afterward. Existing positive count, exact close count, zero remaining untagged sockets and staying-member liveness assertions remain. An initial attempt to return the raw socket across contexts correctly failed the Workers I/O restriction; the corrected same-context fixture passes all seven cases. Independent security and test-design reviews pass.

A surgical negative control removed only legacy target selection, rebuilt the package consumed by Workers, and made the legacy assertion fail (expected one closure, received zero). Production source was restored and rebuilt immediately afterward. No production authorization, timeout or expected result changes are included. Current-main integration and the final positive run passed. Full required PR CI, including the corrected shard and aggregate, passed before merge.

## Completion

PR [#3326](https://github.com/raphaeltm/simple-agent-manager/pull/3326) merged at 17:08 UTC on 2026-12-28 as `49c56ef9a42aea8697786f963db7303fa362e9b0`, after full ready-PR CI [52336992046](https://github.com/raphaeltm/simple-agent-manager/actions/runs/52336992046) passed on `20c89137b`. All local specialist and A–F completion reviews passed. CodeRabbit's trusted request succeeded; its two review notes were resolved with a fix or specialist-supported rationale, and later incremental reviews explicitly skipped. Current-head Codex completed without findings and no review threads remained.

The [51-second annotated Library video](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MAYH6EJYP5SD7BRJ84NFAF6Z) was downloaded, byte-checked and fully decoded. It separates real Mac/UI footage at `79100b14a` from local lifecycle and Workers controls. The combined final revision was not rerun natively. Fresh integration Go/security reviews, full machine/config race tests (59.226/1.137 seconds), Darwin integration-test cross-build and the final seven-case Workers run passed after replay onto main's startup-pipe hardening (#3328).

The coordinator was notified of merge and released to continue #3339. The shared Mac and staging had already been returned clean; no further access, rental, Apple install, account credential or second-factor change occurred. Main CI is monitored separately for the merge commit. Merged does not mean deployed: the change is expected in the next daily release after green main CI and reaches production only after the owner approves that update.

## Post-merge test readiness follow-up

Main CI [52344172292](https://github.com/raphaeltm/simple-agent-manager/actions/runs/52344172292) failed the unchanged step-up Escape cancellation test. Its failure output retained the open dialog and idle result; the unchanged ten-test file passed locally, as did thirty bounded copies of the cancellation case. The exact CI schedule was not naturally reproduced. Investigation is tracked in idea `01MAYTTKX59KDBASAY0WB14JDD`.

A scratch MutationObserver diagnostic exercised the real action, hook and dialog: the heading became observable before the passive effect installed Escape handling, and an Escape in that window was lost. Awaiting async React `act` around the opening click flushed the effect; the same controlled Escape then rejected with `StepUpCancelledError`, with one action call. Removing only that barrier from the diagnostic failed specifically on the missing cancellation result. This demonstrates a reachable ordering window, rather than proving the exact CI schedule.

The test-only correction awaits `act` around that click. Its heading, one Escape, exact cancellation error and exactly-one-action assertions remain unchanged. No production authentication, factor configuration, retries, expected result or timeout changed. The actual unfiltered file passes all ten tests; test-design, completion and security reviews pass. The follow-up PR's CI and relevant staging evidence remain merge gates.
