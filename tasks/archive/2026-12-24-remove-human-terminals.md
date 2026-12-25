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
- [x] Validate lint/typecheck/test/build and Playwright at 375/1280 with stress fixtures; upload screenshots to Library.
- [x] Local specialists and task completion review; address all findings.
- [x] Staging deploy via reserved installation service; fresh real VM heartbeat/start/chat/log/exec and removed endpoint checks; clean VM and release slot.
- [ ] Ready PR, CI, manually requested CodeRabbit, review findings, merge and main CI.
- [ ] After merge update scratchpad A1 and obsolete PTY bug idea; report PR and removal counts to parent.

## Validation progress

- Guided sign-in baseline and post-removal: 88 tests pass; Claude retains its internal Sandbox helper pseudo-TTY, independent of the removed VM PTY.
- Approved commands merged from main: API83, actual Worker1, VM lifecycle race68 and secret runner race13 pass. API full19,456 tests pass/8 skipped; root lint22tasks, typecheck36tasks, build18tasks pass. Web full5,585 pass then one load-sensitive timeout; isolated file19/19 pass.
- JWT contract72; token/proxy/idle80; independent specialist179 pass. Full Go server1,716 pass/4skip and other packages pass, no race reports after isolating inherited harness HOME settings. Final Worker approval46, boot-log/proxy race27 and auth matrix15 pass; actual Docker boot-log E2E receives20WebSocket messages and18HTTP entries, cleanup verified.
- UI:24 true-theme/stress audits,8linked-chat,8panel/geometry,2Share,4token-failure recovery,12Files/Git audits pass at375/1280. Connection retry regression reproduced before fix. Screenshots inspected; rubric4/5/4/4/4. Coordinator resolved Library capacity;12screenshots uploaded under /pr-evidence/3246/,2,219,037bytes total. No external image host or evidence binary committed.
- Security/cloudflare/constitution/env/docs/Go/test/UI local reviews pass. Sonar gate passes0.6%duplication/zerohotspots;11advisory findings reviewed. Final-head Codex review has no findings. CodeRabbit requested manually via trusted workflow51476789154, then explicitly skipped(botuser); no retrigger.
- PR3246 ready, subscriptions registered. Draft overlaps3231/3241 untouched. Current head a76de819 is test-only ahead of staging candidate aa7a59; both resolve to VM release11dc3e07d2331d744e53dfcbf1ece7bd252d7910.
- Staging2 deploy35dcfe9b3376352c6c9db8c32cb59e59 completed01:24:50Z. Fresh node01MAJTGMM2AA86TTASJBJT4ZHJ heartbeat and matching binary verified; workspace01MAJTNWA7K0A8H3ZKQFVPTET8 starts. Chat PR3246_CHAT_OK and real exec_with_secrets exit0/marker verified. Boot log16entries+complete, four retired terminal URLs404. Live token503→Retry restores worktrees/files/Git200 at375/1280; no overflow/terminal controls.
- Test task completed; workspace, VM and temporary profile deleted200, nodes[] rechecked. Standard staging smoke8/8 pass; workload-login server session revoked and verified absent. Staging reservation released01:35Z, holder none/queue empty.
- Final task-completion implementation review PASS: all six cross-reference checks pass, no hidden code/test gap. All technical CI checks pass at a76de819. This task is archived under the authorized /do workflow; release metadata, merge/main CI and idea updates remain tracked by the SAM task until completion.
