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
  Not acted on here: main pushes are not gated (deploy.yml), and SonarCloud's analysis of `main`
  is a SonarCloud project setting the brief forbids changing. Stated in the PR for the owner.
- Timing over 860 analyses: start lag median 17 s, p99 838 s, max 878 s; duration median
  497 s, p99 879 s, max 885 s.
- Last 100 merged PRs (merged 2026-12-25T23:00 .. 2026-12-29T13:01): 84 success, **14
  failure**, **2 no result** on the merged head. 13 of the 14 failed `new_security_rating`
  (2-5 vs threshold 1), one `new_duplicated_lines_density` 21% vs 3%.
- Open ready PRs right now: 6 success, 5 no result (#3338, #3348, #3353, #3373, #3374), 0 red.
- The SAM app comments as GraphQL `Bot` `simple-agent-manager` (REST `simple-agent-manager[bot]`);
  its collaborator permission reads `none`, so app authors are matched by an allowlist.
- SonarCloud's public API gives, per PR, the analysed commit (`project_pull_requests/list`), the
  failed conditions (`qualitygates/project_status`) and the findings (`issues/search`,
  `hotspots/search`); e.g. #3355: `new_security_rating` from two `VULNERABILITY` issues.
- `.github/workflows/deploy.yml` says SonarCloud must not suppress deploys: main pushes are
  not gated.

## Design

- New job `sonarcloud` (`SonarCloud on PR head`), ready PRs only, in the gate's `needs`. It
  `needs` the same jobs as the gate (minus itself) and runs with `!cancelled()`, so it reads
  SonarCloud once, after the rest of the suite, and never sleeps on a runner (coordinator
  request: runners are congested). Re-running this one job is the retry.
- Reads the check runs on `github.event.pull_request.head.sha` filtered to app id 12526 /
  slug `sonarqubecloud` / the check name; the newest run decides, except that a newer run
  without a verdict cannot hide a failure (an older success never outranks a newer run).
- Two switches in ci.yml: `SONARCLOUD_GATE_ON_FAILURE` (red, other non-success, still
  running) and `SONARCLOUD_GATE_ON_MISSING` (no run started) — `block`|`report`; anything else
  blocks. Shipped report-only pending Raphaël's call (coordinator is asking him: block on red,
  missing stays report-only).
- Missing: "not started yet" within 20 min of the push, "SonarCloud skipped this commit"
  after that (observed max start lag 878 s).
- Exception (Raphaël's decision 2026-12-29, replacing an owner-review design): agent-written PR
  conversation comment (a body edit restarts all of CI; a comment does not), then re-run this one
  job. Two cases: `never ran` (no verdict after the measured window; a live result always wins)
  and `finding incorrect` (a reasoned line per failed condition and per finding behind a rating
  or hotspot condition, checked against SonarCloud's public API; minimum reason length, no
  duplicates). `Commit: <head SHA>` binds it to the head. Writers: users with write/admin, and
  the allowlisted SAM app account (shared by every agent). Others, edited-by-other, hidden: ignored.
- Wait clock: max(SonarCloud suite creation, or this workflow run's `created_at` when there is
  no suite, and PR creation); N = 20 min per leg (start, then finish from the run's start).
- No validated PR-body attestation: the job summary names the check run, conclusion and
  completion time. The PR template gets one soft (unvalidated) checkbox asking agents to quote it.

## Implementation Checklist

- [x] `scripts/quality/sonarcloud-head-gate.ts` (classification, decision)
- [x] `scripts/quality/sonarcloud-exception.ts` (agent-written exception) and `sonarcloud-clients.ts`
- [x] `scripts/quality/check-sonarcloud-head.ts` (decide once, summary, annotations, re-run command)
- [x] `pnpm quality:sonarcloud-head`
- [x] ci.yml job (needs = gate's needs) + gate `needs`
- [x] Behavioral tests through the real entry point and fake GitHub and SonarCloud APIs
- [x] Workflow simulator tests (ready PRs only; after the suite; gate fails when it fails)
- [x] Discrimination: delete each guard once, confirm its test goes red (33 guards after the redesign, then 6 for the review fixes and 4 for the test review; each went red once)
- [x] Staging reference + PR template + scripts/quality/README.md + /do merge step updated
- [x] Findings reported to coordinator before any blocking switch
- [x] Review round 2 (security, tests, task validation, docs, constitution) fixed: marker must be
      the first line; linear-time parsing; rule keys removed; unknown metrics, empty findings and
      no failed condition refused; "never ran" waits for every no-verdict run; a newer run without
      a verdict cannot hide a failure; lone CR quoting; a failed comment read keeps the known
      result; GraphQL rate limit named; memoised SonarCloud reads; strict fakes; CLI exit-status,
      ci.yml wiring and job-name tests; docs and other written rules aligned
- [x] Live run of the real script against open ready PRs on the final code (9f20c12dd,
      2026-12-29 15:04Z): 13 open ready PRs, 6 green, 7 no result, 0 red; report mode exit 0 on
      13/13; with both switches at block the 7 without a result would fail. The live findings
      reader on the red merged heads of #3355, #3341, #3328 named every failed condition's issue
      keys (2/2, 2/2, 1/1).
- [ ] Real CI run on this PR shows the job reading the real SonarCloud run (recorded in the PR
      body, "Staging Verification", once the ready run finishes)
- [x] Replaced PR #3379 with a single-commit PR: #3379's branch history held two real SonarCloud
      issue keys as test fixtures, which the PR-range secret scan flags; fixtures now use
      synthetic keys

## Acceptance Criteria

- [x] A head whose SonarCloud run failed fails the gate in block mode (incident test)
- [x] A green head passes (control)
- [x] A missing result fails with a distinct, plain message in block mode
- [x] An exception by the SAM app or a write/admin user on the exact head passes; other apps,
      read/none users, older-commit, edited-by-other, hidden, too-early, red-plus-never-ran and
      blanket "finding incorrect" comments do not
- [x] A same-named run from another app is ignored
- [x] Draft PRs and main pushes do not run the job
- [x] Report-only is inert (tests + live run)
- [x] Written rule and PR template match what CI does

## Residual Risks

- An agent can pass SonarCloud by design; the check makes the reasoning complete and visible in
  the job summary, not true. Readers judge it.
- A pass is read once: a later SonarCloud result or a hidden exception counts only on the next run
  of the job, and a comment's author can edit its commit line to a new head.
- The job runs the PR's own code (normal for `pull_request` CI); review catches tampering.
