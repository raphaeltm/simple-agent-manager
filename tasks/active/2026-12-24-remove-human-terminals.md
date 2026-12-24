# Remove human terminals (scratchpad A1)

Authorized by Raphaël via task 01MAJNW25XKY8BGE0VZTHQM2ES. Merge after gates pass.

## Problem and scope

Remove unused browser terminal, shared terminal package and VM PTY/terminal endpoints. Preserve workspace chat/files/Git, boot logs, guided Claude/Codex login, exec_with_secrets and approved commands. Final-state terminal terminology is unrelated.

## Preflight and research

Classes: cross-component-change, public-surface-change, docs-sync-change, security-sensitive-change, ui-change, infra-change.
Read idea 01M86SF2WQ4XJRTEG93SB1SHE1 section 7.1, /do, UI/test skills, rollout compatibility rule 54. Token route serves chat and boot logs; preserve JWT audience workspace-terminal for running agents. workspace_pty.go also contains container discovery used by chat/Git: retain under neutral naming. Remove terminal idle signal only; keep every other policy input.
Data flow retained: web get connection token -> API validates owned workspace/session -> signs session-bound JWT -> proxy validates live auth -> VM auth -> chat/boot log. Commands use MCP -> secret exec service -> VM secretexec runner; guided login uses account auth subprocesses.
UI options: (1) retain tabs, remove terminal entries; (2) replace page with chat-only route; (3) redesign workspace tool layout. Choose (1): smallest scoped deletion, preserves file/Git controls and avoids draft #3231 conflicts. VM overlaps draft #3241; preserve shared helpers.
SAM provides isolated output branch; work here instead of sibling worktree. Task recorded on assigned branch to preserve existing main and avoid outside-repo writes.

## Checklist and acceptance

- [x] Run baseline guided login and command execution behavioral tests before deletion.
- [x] Rename VM connection token API/types/services/callers; preserve old agent JWT wire compatibility and auth/session liveness tests.
- [x] Remove browser terminal UI/state/shortcuts/feature config and package dependency.
- [x] Delete packages/terminal and all live build/lint/test/CI/docs references.
- [x] Remove VM PTY manager/package, terminal WS/resize endpoints and terminal-only config; retain shared container resolution.
- [x] Remove terminal activity and its idleness influence without changing other idle signals; test controls.
- [x] Update public docs, specs and steering references; leave historical records and final-state terminology intact.
- [ ] Validate lint/typecheck/test/build and Playwright at 375/1280 with stress fixtures; upload screenshots to Library.
- [ ] Local specialists and task completion review; address all findings.
- [ ] Staging deploy via reserved installation service; fresh real VM heartbeat/start/chat/log/exec and removed endpoint checks; clean VM and release slot.
- [ ] Ready PR, CI, manually requested CodeRabbit, review findings, merge and main CI.
- [ ] After merge update scratchpad A1 and obsolete PTY bug idea; report PR and removal counts to parent.

## Validation progress

- Guided sign-in baseline and post-removal: 88 tests pass; Claude uses only internal Sandbox helper pseudo-TTY, VM PTY is independent.
- Secret exec: VM baseline 15 tests pass; API exec boundary rerun 39 pass after rebuilding shared artifacts. Approved commands feature is not on base main; its existing runner path remains covered.
- Root typecheck 36 tasks pass. JWT contract 72 pass; token/proxy/idle 80 pass; independent specialist 7 files/179 pass.
- Phase5 security/cloudflare/constitution/env/docs PASS. Completion review WARN only pending release gates. UI/Go final review and staging still pending.
- PR #3246 open draft, PR event subscription registered. Known overlap draft #3231 and #3241 untouched.
- Staging has a live investigation node; staging reservation released. Staging2 login verified, zero nodes, reserved at 00:41Z (turn until 00:51Z). Use staging2 fresh VM.
