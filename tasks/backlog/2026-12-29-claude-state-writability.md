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

| State/event | Actor/precondition | Result/invariant |
| --- | --- | --- |
| Fresh injection | Bootstrap, configured user HOME | User owns new home folders; system files retain system writer |
| Startup | SessionHost, effective user/env | Writable Claude projects passes; known denied folder fails safely before agent starts |
| Prompt | Accepted prompt with captured process configuration | Recheck writability; safely classify a mid-prompt denial without raw stderr |
| Sleep/wake | Existing capture and exact restore | Saved modes/content survive; non-root user can write afterwards |
| Probe unavailable | Missing executable/transport | Unknown is distinct from proven permission denial |

## Checklist

- [ ] Complete writer and root-exec inventory; fresh and restored non-root baseline.
- [ ] Fix runtime-file HOME writer, with no blanket home chown/chmod or permission loosening.
- [ ] Early bounded state failure on real startup/prompt path, phase/folder/category only.
- [ ] Regression tests fail before fix; normal fresh and capture/restore/write controls pass.
- [ ] Enumerate agents and runtimes sharing path, exercise container and standalone.
- [ ] Relevant Go test/race/vet/build and repository checks; document exact totals and limits.
- [ ] Update public VM-agent reference; specialist review including task completion.
- [ ] Reserve staging once deployable; installation-service deployment; new VM/new agent heartbeat.
- [ ] Real Claude manual compact, sleep/wake, compact again; delete resources and release slot promptly.
- [ ] Reviewed annotated MP4 in Library, linked in PR; CI and CodeRabbit request/wait; merge and main CI.
- [ ] Link PR on original idea; leave idea open until shipped and postrelease check passes.

## Acceptance and release follow-up

No changes to nested containers, credential isolation, host state modes or exact restore. Errors contain no file contents, credentials, environment values or raw stderr. Do not repair unknown ownership by changing all of HOME. New agent releases use the existing content-addressed version gate; old agents keep their old behavior until replaced.

Production releases require Raphaël's approval; never run Deploy Production. After release check that there are no new failed tasks due to permission failures on an agent state folder; only then close the originating idea.

## References

Rules 39, 46, 54, 61, 71, 78; PR #3366. Investigation details stay private; publish only synthetic reproductions and aggregate findings.
