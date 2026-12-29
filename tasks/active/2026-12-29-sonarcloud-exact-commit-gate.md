# CI enforces "SonarCloud is green on this exact commit"

## Problem

On 2026-12-29 PRs #3328 and #3341 merged with a red SonarCloud check, and a child agent
reported "SonarCloud passed" for a head SonarCloud never analysed. The written rule
(`.agent-instructions/reference/rules/13-staging-verification-full.md`, "All CI Checks Must
Pass") was enforced only by agents reading it. Make CI decide instead.

Coordinator: task 01MAT689Y04HJPDHQ1PPS3RB9H. Do not merge without its OK.

## Research Findings

- The only required check on `main` is `Durable Object Workers`, the gate job in
  `.github/workflows/ci.yml`; anything it `needs` is merge-blocking. Its `needs` list is
  pinned to "every job except PR Evidence" by `scripts/quality/ci-draft-and-gate.test.ts`.
- SonarCloud runs as **Automatic Analysis** (`navigation/component`: `ciName: Autoscan`),
  GitHub App `sonarqubecloud`, app id 12526, check run `SonarCloud Code Analysis`. It creates
  the check run when an analysis starts and completes it when done.
- Skipped heads (#3348 `e861356656`, #3353 `01130ddf20`, #3351 `e9931a26ec`): GitHub created
  the `sonarqubecloud` check suite at push time (like every installed app) but it stayed
  `queued` with zero runs: SonarCloud never started an analysis. SonarCloud's background-task
  log (`api/ce/activity`) needs org-admin auth (401/403), so the cause on SonarCloud's side is
  not visible to agents.
- Over 1,152 PR pushes (2026-12-20..29) 292 (25%) got no analysis. Ruled out: load (skip rate
  is higher when fewer analyses are in flight), an analysis already running on the same PR,
  the pusher (every push is by `simple-agent-manager[bot]`), and file type (single commits:
  27% skipped with production code, 22% test-only, 34% non-code; merges 16%). Skips cluster in
  time (P(skip | previous push skipped) = 0.49 vs 0.25 base), which points at windows on
  SonarCloud's side. After a skip, the PR's next push was analysed 43% of the time.
- SonarCloud's last `main` analysis is 2026-12-15 (`navigation/component.analysisDate`).
- Timing over 860 analyses: start lag median 17 s, p99 838 s, max 878 s; duration median
  497 s, p99 879 s, max 885 s.
- Last 100 merged PRs (merged 2026-12-25T23:00 .. 2026-12-29T13:01): 84 success, **14
  failure**, **2 no result** on the merged head. 13 of the 14 failed `new_security_rating`
  (2-5 vs threshold 1), one `new_duplicated_lines_density` 21% vs 3%.
- Open ready PRs right now: 6 success, 5 no result (#3338, #3348, #3353, #3373, #3374), 0 red.
- Repository owner is a personal account (`raphaeltm`), so only the owner holds `admin`.
- `.github/workflows/deploy.yml` says SonarCloud must not suppress deploys: main pushes are
  not gated.

## Design

- New job `sonarcloud` (`SonarCloud on PR head`), ready PRs only, in the gate's `needs`.
  Runs `scripts/quality/check-sonarcloud-head.ts`, which reads the check runs on
  `github.event.pull_request.head.sha` filtered to app id 12526 / slug `sonarqubecloud` /
  the check name, newest run decides.
- Waits: missing if no run has started 20 min after the push (suite `created_at`), total wait
  capped at 45 min. Reruns decide at once.
- Two switches in ci.yml: `SONARCLOUD_GATE_ON_FAILURE`, `SONARCLOUD_GATE_ON_MISSING`
  (`block`|`report`; anything else blocks). Shipped report-only pending Raphaël's call.
- Exception: a review (Approve or Comment) by a `User` with live `admin` permission, on the
  exact head commit, not edited by anyone else, containing `SonarCloud exception: <reason>`.
  Then re-run failed jobs.
- No PR-body attestation: the gate's job summary names the check run, conclusion and
  completion time; an agent-written line would add nothing CI does not already read.

## Implementation Checklist

- [x] `scripts/quality/sonarcloud-head-gate.ts` (classification, exception, decision, client)
- [x] `scripts/quality/check-sonarcloud-head.ts` (bounded wait, summary, annotations)
- [x] `pnpm quality:sonarcloud-head`
- [x] ci.yml job + gate `needs`
- [x] Behavioral tests through the real entry point and a fake GitHub API
- [ ] Workflow simulator tests (job runs on ready PRs only; gate fails when it fails)
- [ ] Discrimination: delete each guard once, confirm its test goes red
- [ ] Staging reference + PR template + scripts/quality/README.md updated
- [ ] Report findings to coordinator before any blocking switch
- [ ] Real CI run on this PR shows the job reading the real SonarCloud run

## Acceptance Criteria

- [ ] A head whose SonarCloud run failed fails the gate in block mode (incident test)
- [ ] A green head passes (control)
- [ ] A missing result fails with a distinct, plain message in block mode
- [ ] An admin exception on the exact head passes; bot, non-admin, older-commit, edited, and
      wrong-state reviews do not
- [ ] A same-named run from another app is ignored
- [ ] Draft PRs and main pushes do not run the job
- [ ] Written rule and PR template match what CI does

## Residual Risks

- Exception design: residual risk reported privately to the owner.
