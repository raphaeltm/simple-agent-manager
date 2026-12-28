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
- [ ] Quote one approved Mac rental/test plan when otherwise ready; real service/staging verification and Library MP4
- [ ] Parent merge clearance, only own commits on current main, CI and CodeRabbit gates

## Acceptance

Mac owner can see what to update and how, without SAM receiving account credentials or changing owner files. A failed/unsupported scan is visibly unknown, not current. CLT never masquerades as Xcode. Missing Docker is never shown on a Mac. Linux reporting and update controls retain behavior. Existing authorization rejects macOS/Xcode update requests. No merge or spend without required coordination.

## Local validation checkpoint

Full Go machine/config tests and focused race tests pass; Darwin arm64 cross-build including the opt-in read-only live test passes. API route tests (64), web tools/Node tests (57), and final four Playwright cases (375/1280, both themes, owner disclosures/links and no Docker/update controls) pass. Root lint, typecheck and build pass. Full parallel tests hit twelve installer five-second timeouts; the serial installer run passed 853 tests, and the full web run passed 6,162 tests. The full serial root run reached its 15-minute limit without an API suite result; a bounded two-package retry is pending. Existing runtime-tunables failures are separately tracked. Security and Go review PASS; docs/constitution/test review PASS for local scope. Live Mac, staging MP4, CI and merge gates remain pending.

Readability follow-up: extracted cached-offer filtering and failure assertions, replaced nested UI expressions, and made props read-only after Sonar feedback. Go/UI reviews reconfirmed PASS; focused race/web tests and web typechecking pass; final four-case browser audit passes (33.6s). Full-root test completion, current-head automated analysis, live Mac/staging evidence, task-completion review and merge clearance remain gates.
