# Claude state directory writability

## Problem

Claude can fail during compaction when its state directory cannot be written. SAM should report a bounded phase, folder and error category rather than only a generic prompt failure. Historical ownership and environment are unknown; this change must not claim to reconstruct them.

## Research and preflight

- Classes: business-logic-change, security-sensitive-change, infra-change, docs-sync-change.
- Current main `db02fd7fa`: fresh non-root default-image state writes pass. An absolute runtime file under HOME is injected by `ensureProjectRuntimeAssets` as root; its parent is root-owned 0755 and denies the agent user's later `projects` creation. This is a reproduced current mechanism, not proof of the historical cause.
- `TestIntegration_RuntimeFilesLeaveAgentStateWritable` reaches that production writer and fails on old code for absolute Claude/Codex paths; home-relative injection also fails to reach HOME because the quoted tilde remains literal.
- #3366 changes host state files, not these container HOME paths. Keep those modes and its isolation guarantees intact.
- Default devcontainer config is generated in bootstrap; the older scripts/vm template is not the runtime config. Image/repository lifecycle hooks may write agent state; SAM must check rather than assume their permissions. Credentials for Claude are environment-only; MCP goes over ACP; root installs write global tool locations; snapshot extraction uses the target user. Runtime files are the identified SAM-owned HOME writer.
- Nearby PRs #3340, #3351, #3354 and #3338 overlap startup, process lifetime or SAM tools. Rebase before pushes and resolve against current code.

## Verification depth

Level 2 transition table; reuse process/restore ownership, no new concurrent protocol or authority.

| State/event                     | Actor/precondition                                           | Result/invariant                                                                      |
| ------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Fresh injection                 | Bootstrap, configured user HOME                              | User owns new home folders; system files retain system writer                         |
| Startup                         | SessionHost, effective user/env                              | Writable Claude projects passes; known denied folder fails safely before agent starts |
| Prompt                          | Accepted prompt with captured process configuration          | Recheck writability; safely classify a mid-prompt denial without raw stderr           |
| Sleep/wake                      | Existing capture and exact restore                           | Saved modes/content survive; non-root user can write afterwards                       |
| Probe unavailable               | Missing executable/transport                                 | Unknown is distinct from proven permission denial                                     |
| Probe refuses or is interrupted | Pending startup/machine note; cancel or timeout during check | No ACP invocation or lost note; timeout cannot restore prompting status               |

## Checklist

- [x] Complete writer and root-exec inventory; fresh and restored non-root baseline.
- [x] Fix runtime-file HOME writer, with no blanket home chown/chmod or permission loosening.
- [x] Early bounded state failure on real startup/prompt path, phase/folder/category only.
- [x] Regression tests fail before fix; normal fresh and capture/restore/write controls pass.
- [x] Enumerate agents and runtimes sharing path, exercise container and standalone.
- [x] Relevant Go test/race/vet/build and repository checks; document exact totals and limits.
- [x] Update public VM-agent reference; specialist review including task completion.
- [ ] Reserve staging once deployable; installation-service deployment; new VM/new agent heartbeat.
- [ ] Real Claude manual compact, sleep/wake, compact again; delete resources and release slot promptly.
- [ ] Reviewed annotated MP4 in Library, linked in PR; CI and CodeRabbit request/wait; merge and main CI.
- [x] Link PR on original idea; leave idea open until shipped and postrelease check passes.

## Writer inventory and runtime coverage

| Writer/boundary                                                                                | Finding and handling                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Generated default devcontainer config (`bootstrap.go:writeDefaultDevcontainerConfigForMode`)   | No Claude mount or state mkdir. The default image's root exec has `/root` HOME; a non-root session uses its own HOME. Fresh non-root default-image writes passed.                                                                                                                                                                                                        |
| Repository devcontainer image, features, post-create/post-start                                | Repository-defined hooks can create state and modes. SAM's post-create runs Claude installation/MCP commands; post-start starts Happy. No blanket permission repair is safe for arbitrary repository configuration. Startup checks the actual user/environment.                                                                                                          |
| Adapter/global tool installation (`agent_install.go`, `agent_copy_specs.go`, `gateway.go`)     | Root exec installs global tools; shared-copy preparation uses a temporary HOME. Claude credentials use environment injection, not a root-created auth folder. Root process-cleanup execs only inspect/signal processes.                                                                                                                                                  |
| SAM MCP and settings (`session_host_agent_config.go`, `session_host_sam_tools.go`, handshake)  | Claude MCP configuration is sent over ACP; model/effort settings are environment values. No Claude-folder mkdir in these helpers. Codex/Vibe have their own user-targeted config writers.                                                                                                                                                                                |
| Runtime assets (`bootstrap.go:ensureProjectRuntimeAssets`)                                     | Reproduced root-owned HOME/state parent. Fixed at this writer for effective HOME and configured `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_DATA_HOME`, including container and runtime overlay values. New user files/directories are private. System files retain the root writer. Old denied folders produce a bounded runtime-files error without changing modes/owners. |
| Snapshot capture/restore (`session_snapshot_container.go`, `session_snapshot_home_restore.go`) | Real default-image capture and restore as uid 1000 passed, then writes to all harness directories passed. Capture, validation, exact extraction and credential exclusions are unchanged.                                                                                                                                                                                 |
| Other root bootstrap execs                                                                     | Apt/global tools, `/etc` SAM env and git helper/configuration, and `/workspaces` ownership; none is a Claude HOME-state repair.                                                                                                                                                                                                                                          |
| #3366 host files                                                                               | `statefiles` applies to the host persistence folder, databases and spools. Does not touch container HOME. Unchanged.                                                                                                                                                                                                                                                     |

Rented VM Docker execution and standalone execution use the same SessionHost startup/prompt checks. Instant and own Linux/Mac workspaces use the standalone launcher, as their process user. Claude writes the projects tree; Codex, Gemini, Antigravity, OpenCode, Amp and Vibe do not, so they do not get a Claude-specific probe. The runtime-file ownership fix covers all their configured HOME/state roots on rented VMs; standalone file injection already writes as its process user. Snapshot controls exercise every directory in `snapshotHarnessPaths` on both paths and on real Docker.

## Validation progress

Implementation and local review are complete. Archived at the /do pre-staging checkpoint; live verification, video, CI and merge are still pending and tracked by the owning task and PR. This is not a completion claim.

- Production root-writer regression failed before implementation for absolute Claude/Codex paths and home-relative Claude injection; passes after the fix.
- Standalone and real-Docker startup/prompt controls pass, including permission loss during a prompt, custom root, an existing file at `projects`, and retirement of an old state diagnosis before a failed credential retry.
- HTTP start endpoint → runtime-assets HTTP → SessionHost → ACP permission loss → task-status HTTP callback passes. Fresh startup keeps the existing `agent_start_failed` lifecycle code and carries the bounded diagnosis in its reason; other startup/prompt task failures retain the safe state diagnosis in `errorMessage`.
- Full hibernate/wake controls and production Docker HOME archiver/download/validate/extract/write controls pass. Saved private modes and synthetic conversation bytes are retained.
- Discrimination in an isolated checkout: disconnecting startup probe wiring fails `denied-startup` and `file-at-projects`; removing the pre-prompt probe fails `denied-prompt`; removing the post-error probe fails `denied-during-prompt`; removing private typed task classification fails the HTTP `during-prompt` callback test; extracting as root fails the real Docker restore/write test; using root for HOME runtime files fails every owner/write case. Restoring all changes passes the focused baseline. No mutation remained in the implementation checkout.
- Focused race checks, Go vet, Go build, diff whitespace and optional-field analyzer pass. Docs build and discrimination controls completed. Staging and final external gates remain pending.
- Docs build passed (330 pages), as did file-size, large-binary and no-secret-readback checks. The first full Go run collected 6,238 tests/subtests: 6,180 passed, 45 skipped, 13 failed (parent tests counted). Failures were the now-fixed overbroad SAM-tools warning assertion and server snapshot fixtures importing the developer's ambient state root. Thirty-six packages passed, two had no tests, and ACP/server needed a clean-environment rerun. The following completed rerun supersedes those failures; the first run itself was not green.
- Clean-environment ACP/server rerun passed: 3,936 tests/subtests passed, 34 skipped, both packages passed. The other 36 tested packages passed in the full run; two packages had no tests. The ambient-state-root failures do not recur with developer overrides removed.
- Local Go and security reviewers report PASS after fixing effective HOME/state roots, `EEXIST`, atomic prompt snapshot and stale startup diagnosis. Test-engineer review is ADDRESSED after adding default-HOME controls and a narrow CI invocation for the real Docker snapshot test. Completion review found a directory-alias writer bypass; reproduced injection through a root-owned symlink into HOME, followed by a denied non-root state write. Physical directory resolution now selects the user in that case, without an added image utility dependency. Prospective root writes to final-file symlinks are refused safely, preserving their target; unrelated dangling state overrides do not block valid system injection. Docker regressions cover these cases. Go review closed the alias finding; completion review closed the implementation finding after source follow-up. Final staging evidence remains pending.
- Sonar reported two new unqualified host Docker commands. Both now use the existing trusted absolute `container.DockerCLIPath()` helper; the candidate rescan passed its quality gate. The two new test helpers were split into focused setup and assertion helpers; focused native, Docker and race checks pass. Existing touched-function findings are recorded separately.
- Draft PR: https://github.com/raphaeltm/simple-agent-manager/pull/3378. Initial task-file-only direct-main push was rejected by the required status check; the record is in the PR branch instead.
- CodeRabbit was requested manually at readiness through trusted workflow run 52543843797, which succeeded. Its review-limit response ended the wait under rule 25; no findings were returned. The automatic Codex review completed with no findings. Full CI is progressing; the annotated-video gate is intentionally still pending live verification.
- Candidate `92b8adfa4` passed a fresh-VM staging run: manual compact native boundaries 0→1, snapshot sleep/wake, retained original state marker and a new state write, then compact 1→2. Both workspaces and the node were deleted with absence confirmed; staging was released immediately. Reviewed annotated Library MP4 and run details are linked in the PR. Final current-head verification remains tracked there.
- Main then landed #3374's startup-note handling. Conflict resolution retains its extracted startup helper and moves the typed state failure into that helper. Interaction review found notes could be consumed before a state refusal; the first probe now precedes note consumption. Cancellation/deadline guards retain pending notes and terminal timeout status. Actual Node filesystem tests failed before these fixes for both note kinds and for barrier-controlled cancellation/deadline; repaired-state prompts deliver each note once. The same denied/repair note control runs on real Docker. Final candidate staging and CI remain pending after this integration.

- Integrated the restart-restore candidate from #3391 for combined validation. This PR must merge after #3391 is on main. Its fresh restart fallback now preserves the bounded state diagnosis; real `resumeFromMemory` controls cover no saved conversation and the final fresh attempt, followed by a repaired-folder successful restart. Both denied controls failed before the fix. Turn persistence runs after prompting publication and watchdog setup, before ACP; held persistence cancellation/deadline controls both failed under the old ordering and pass with the integration. No promise of interrupting synchronous filesystem I/O is added.

- CodeRabbit review identified two valid follow-ups. A held real Node post-error probe converted a recoverable ACP disconnect into a terminal failure; the existing crash predicate now returns directly to existing recovery handling before probing, and replacement startup performs its state check. Actual `HandlePrompt`/process-monitor controls reproduce the old failure and pass after the fix; non-crash during-prompt permission detection remains covered. Runtime-file updates now require parent write permission only for entry creation. A real bootstrap/Docker control failed for a writable existing file inside a read-only parent before the fix; the update, read-only-file refusal and missing-file refusal controls now pass with unchanged modes and contents. Focused crash/state/recovery race tests passed, as did Docker writer race controls and bootstrap unit tests.

- Qualification of the superseded staging run: two registrations of an agent-run Mac on another staging account already existed then, so rule 27's literal requirement to delete all nodes was not met. The disposable VM was newly provisioned and its heartbeat and exact agent release were verified. The superseded run does not satisfy the final staging gate; the repeat run awaits approved handling of those registrations.
- A restart-dependency CI test sampled the turn marker after observing prompting but before synchronous persistence finished. Its later saved marker was nonzero, with no cut-off event. The fixture now waits for the real durable marker before sampling it; all no-restart/no-cut-off assertions are unchanged. The old predicate failed locally; eight repeated race runs pass with the corrected wait, and independent Go review passed. Production behavior is unchanged.

## Acceptance and release follow-up

No changes to nested containers, credential isolation, host state modes or exact restore. Errors contain no file contents, credentials, environment values or raw stderr. Do not repair unknown ownership by changing all of HOME. New agent releases use the existing content-addressed version gate; old agents keep their old behavior until replaced.

Production releases require Raphaël's approval; never run Deploy Production. After release check that there are no new failed tasks due to permission failures on an agent state folder; only then close the originating idea.

## References

Rules 39, 46, 54, 61, 71, 78; PR #3366. Investigation details stay private; publish only synthetic reproductions and aggregate findings.
