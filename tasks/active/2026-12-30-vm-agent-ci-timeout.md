# Give VM Agent Test enough time

## Problem and research

The 25-minute job limit cancelled PR #3393 run 52763213458 after its recorded tests passed. Main run 52736513042 reached about 24 minutes on 2026-12-30. Raise the aggregate limit to 40 minutes, leaving 15 minutes above the cancellation and 16 above the observed successful maximum. Preserve every test and per-package Go timeout.

All open PR file lists and the workflow patches in #3409, #3382 and #3354 were checked before editing; none changes this limit. Active SAM task search and agent list found no competing timeout task. Use the existing isolated SAM branch. Task tracking travels with this PR because main requires PR checks.

## Preflight and scope

CI configuration only (`infra-change`), with its adjacent comment; no application behavior, dependency, interface or state transition changes. No model or new regression test is needed for a scalar job budget. Secret Scan must select CI proof and the changed job must pass on the ready PR. No staging reservation or video. If the check asks for staging, stop and report before reserving.

## Checklist and acceptance criteria

- [x] Check duplicate PRs and active tasks before editing.
- [x] Change only VM Agent Test aggregate timeout (25 to 40) and its stale adjacent comment.
- [x] Preserve test commands, package timeouts and shard script.
- [ ] Compare per-package timings across early and late main runs; record a SAM Idea for a demonstrated cause, otherwise describe the limits of the variance evidence.
- [ ] Complete local checks and local specialist/task-completion reviews.
- [ ] Confirm Secret Scan selects CI proof on the ready PR and VM Agent Test passes.
- [ ] Request CodeRabbit manually and resolve any review findings; check final-head SonarCloud and every required gate.
- [ ] Merge and watch the merge commit's main CI to completion, including VM Agent Test.

## Validation and findings

Pending. Publish summarized measurements and links only; no raw log lines, credentials or environment values.

## References

- `.github/workflows/ci.yml`, `vm-agent-test`
- `scripts/quality/staging-video.md` (known-job timeout settings use CI proof)
- `.claude/rules/05-preflight.md`, `.claude/rules/25-review-merge-gate.md`
