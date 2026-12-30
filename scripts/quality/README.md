# Repository quality program

The quality program preserves the existing application runtime while progressively adding
deterministic repository checks. The root developer entry point is:

```bash
pnpm check:fast
```

It runs the formatting ratchet, the Oxlint shadow, authoritative workspace ESLint checks, and
the blocking type-boundary ratchet. CI invokes those same leaf commands rather than maintaining
different matcher logic in workflow YAML; see `.github/workflows/ci.yml` and
`scripts/quality/ci-quality-program.test.ts`.

## CI suite selection

On a pull request each test suite runs only when its inputs changed: a package's suite runs
when that package or any workspace package it depends on changes (`changes` job filters
`api`, `api-unit`, `web`, `public-site` and `packages` in `.github/workflows/ci.yml`). A main
push runs every suite. `scripts/quality/ci-suite-selection.test.ts` derives each suite's
dependency closure from every `package.json`, scans each suite's tests (and the modules they
import) for files they read outside their package, and checks the filters cover both. When it
fails after you add a package, a dependency or a cross-package read, add the path it names to
the suite's filter.

The `Durable Object Workers` shards split files by measured time
(`apps/api/tests/workers/shard-timings.json`, read by the sequencer in
`apps/api/tests/workers/support/`). Unmeasured files get the median. To refresh the timings,
download several runs' `workers-timings-*` artifacts and run
`apps/api/tests/workers/support/update-shard-timings.ts` (usage in its header).

PR Evidence fetches only the merge checkout's first parent (the base GitHub merged into) and
compares its tree with the merge checkout (`scripts/ci/check-ui-compliance.mjs`). A missing base or failed diff is an error,
including when a local parent diff would have succeeded. The required Secret Scan job runs
`check-ci-skip-markers.ts`: it reads the live PR title/body and paginates all branch commits,
rejecting CI skip directives before they can be inherited by a squash merge. API errors,
head changes and incomplete listings fail closed. Title/body `edited` events rerun the
path-selected full suite in the same PR concurrency group: stale metadata must not leave
a green aggregate gate, and an abbreviated edit-only run must not satisfy that gate. No commit text is printed on rejection.

Secret Scan selects [proof for ready PRs](staging-video.md) from the Git diff.
The required gate checks successful results for all selected jobs. Replaying
the last 100 merged PRs through #3348 selected five prose changes (#3370, #3344,
#3334, #3325, #3301), three test changes (#3346, #3296, #3242) and four public
site changes (#3357, #3343, #3320, #3291). Review found no installation changes
among the twelve. #3238 included quarantined audits,
and #3314 changed job dependencies, so both retained staging.
In PR edit history, five earlier video records preceded test or task-only
commits (#3348, #3339, #3327, #3318, #3321). The check revalidates the record
and every intervening commit. Keep private MP4 bytes and credentials out of CI.
The [proof guide](staging-video.md) lists which quality tests select Validate
Deploy Scripts and when a public prose edit can keep a receipt. Keep the
selector's Satteri dependency aligned with Astro's Markdown processor.

Smoke specs and helpers under `tests/smoke/` run through root `pnpm lint` and the
blocking type-boundary ratchet, including specs normally excluded as test code. The
`repo-quality` filter selects Lint and Code Quality Checks for smoke-only changes on
PRs and main pushes; `ci-suite-selection.test.ts` pins this routing.

## Authoritative and advisory layers

- ESLint 9 flat config remains authoritative. `eslint.config.mjs` preserves the captured legacy
  finding set, hosts `@simple-agent-manager/eslint-plugin-sam`, and retains `simple-import-sort`.
- The three `sam/*` rules are `error` (blocking) in production source and `off` in test files as
  of the 2026-08-11 ai-slop debt burn-down, once production sites reached zero. Their ownership,
  stages, and baselines live in `packages/eslint-plugin-sam/rules.manifest.json`; fixtures run
  with ESLint 9 `RuleTester`.
- `sam/no-unguarded-outbound-fetch` is in the ratchet stage: `error` in Worker source with a
  per-file baseline (`packages/eslint-plugin-sam/outbound-fetch-baseline.json`) holding the global-fetch
  sites that existed when it landed. New unacknowledged sites fail; lower the baseline with
  `node packages/eslint-plugin-sam/scripts/outbound-fetch-baseline.mjs --write`.
- `pnpm quality:type-boundaries` is the blocking net-count ratchet. The baseline in
  `scripts/quality/type-boundary-baseline.json` was driven to zero blocking-class debt (0/0/0/0
  across `as-any`, `hono-req-json-generic`, `typed-json-parse`, `local-record-guard`) by the
  2026-08-11 ai-slop debt burn-down, so any single new occurrence now fails the ratchet with
  deterministic `file:line` output. `JSON.parse(...) as unknown` is allowed. Broad
  `Record<string, unknown>` and `as unknown as` populations remain report-only — recorded for
  visibility at 66 and 114 respectively, and never failing the run.
- `pnpm quality:runtime-boundary-semantics` runs the two bounded ts-morph checks for unvalidated
  DO/D1 row narrowing and blind external-payload narrowing. It is not a whole-repo type-aware gate.
  Blocking is driven by `scripts/quality/runtime-boundary-semantic-evidence.json`: when
  `blockingEnabled` is true and its `scope` matches the scope being audited (`apps/api/src` as of
  the 2026-08-11 ai-slop debt burn-down, promoted after reaching 0 diagnostics), any new diagnostic
  fails the run with a nonzero exit code — no `--fail-on-findings` flag required. Other scopes
  remain advisory (exit 0 regardless of findings) until their own evidence is promoted.
- `pnpm quality:shared-flight-joins` (blocking in CI) fails when Worker code (`apps/api/src`, the
  shared, providers and cloud-init packages, and the worker packages #2681 split out) resumes after another request's in-flight read
  in any way other than `joinSharedFlight` / `settleSharedFlight`
  (`packages/worker-core/src/shared-flight.ts`). On the self-hosted celld runtime such a promise never
  settles once its starter's client disconnects, and a request that resumes on its settlement
  runs as part of the starter's request and loses its later D1 calls, fetches and timers when
  the starter answers; the helpers wait under the joiner's own timer. Resuming the joiner on that
  timer is opt-in and off by default: only the self-host build's generated celld entry turns it on
  (`resumeSharedFlightJoinsOnOwnTimer()`), so a deployment without that entry does not get it. Flagged: an `await`/`return` of the shared promise, a `.then`/`.catch`/`.finally`
  on it (awaited or not), and handing it to any other function (a `Promise.race`, a timeout
  wrapper). Shared state is module-scope state, or a field of a class with an instance held in
  module scope (the admin-settings cache). Mark a reviewed exception with
  `// shared-flight-join-allowed: <reason>` on the line above. `--inventory` lists every
  module-scope variable that holds a promise. It does not follow state reached through a
  function parameter (a helper handed a shared entry object is trusted), iteration over a shared
  collection, Durable Object fields (an object's ops survive one of its requests
  answering on celld 0.6.3), `for await`, or a flight held inside a library (jose's JWKS fetch).
  The parameter-reached sites (AdminSettingsCache, the LLM endpoint snapshot, compact-r2) have
  behavioural abandonment tests instead
  (`apps/api/tests/unit/services/shared-flight-abandonment.test.ts`).
- `pnpm lint:oxlint` is report-only. Promotion is forbidden until
  `scripts/quality/lint-adoption-evidence.json` records finding, fix-diff, scope, template,
  suppression, and cold-performance parity. Type-aware Oxlint is disabled.

Boundary guidance and sanctioned Valibot patterns are in
`.claude/rules/51-runtime-boundary-validation.md`. Current helpers live in
`packages/worker-core/src/runtime-validation.ts` and `apps/api/src/schemas/_validator.ts`.

## SonarCloud on PR head

On ready PRs and main pushes, edits to `scripts/quality/sonarcloud*.ts` or
`scripts/quality/check-sonarcloud-head*.ts` select Validate Deploy Scripts. That job
runs the quality tests, including the gate tests. Secret Scan determines staging
proof separately. On success, the summary omits “SonarCloud's chance to run began”.
Other results retain that line. The check run's own timing remains visible.

`pnpm quality:sonarcloud-head` (`check-sonarcloud-head.ts`; classification and verdict in
`sonarcloud-head-gate.ts`, the verdict wait in `sonarcloud-verdict-wait.ts`, the exception in `sonarcloud-exception.ts`, API clients in
`sonarcloud-clients.ts`) is the CI job `SonarCloud on PR head`. SonarCloud runs as Automatic
Analysis, a GitHub App (`sonarqubecloud`, app id 12526) that posts the check run `SonarCloud Code
Analysis`; no workflow produced it before, so a red or absent result never failed CI. The job runs
on ready PRs after every other job except PR Evidence (the gate's `needs`, minus itself; the gate
depends on it), reads that app's runs on `github.event.pull_request.head.sha` (the newest
decides; a newer run without a verdict cannot hide a failure), and decides a posted result at once.

**Bounded verdict wait.** While SonarCloud is still analysing or has not posted, the job re-reads
every `SONARCLOUD_GATE_VERDICT_POLL_SECONDS` (default and floor 30 s) until a verdict or until
`SONARCLOUD_GATE_VERDICT_WAIT_SECONDS` (default 25 min, clamped in code to 30 min) after this
workflow run's `created_at`, then decides as below. The clock is the run's creation from the API,
never a commit date; a re-run keeps it, so a re-run does not wait again. A manual run with no
`GITHUB_RUN_ID` does not wait. Why: on a quiet queue the job's `needs` can finish before
SonarCloud. On the 45 completed ready-PR runs of 2026-12-28 the job would have started a median 26
min after the run's creation (fastest quarter 14 min or less), and 3 of the 45 heads were still
being analysed then; all three ended green, so deciding at once would have blocked three good PRs.
The 25 min is the p99 (and maximum) of SonarCloud's completion over the 93 analysed heads of the
last 100 merged PRs, 1494 s after the head's first pull_request CI run was created (median 535 s,
p90 816 s), rounded up. Runner cost: a job that starts after 25 min, or finds a result posted,
waits nothing; otherwise it waits on the runner it already holds until the result, at most
(25 - m) minutes. On 2026-12-28 that was 3 of 45 runs still being analysed, waiting 2, 3 and 6
minutes. A head SonarCloud never analyses (7 of the last 100 merged heads; about a quarter of all
pushes) waits the full (25 - m) whenever the job starts before minute 25 (21 of those 45 runs did),
between about 1 run in 30 and 1 in 8,
and again on each new run of that head (a body edit, marking ready); a fork without SonarCloud
would wait on every ready PR. A brief API outage while waiting keeps waiting; only a read that
fails at the deadline decides, and it fails closed. The job's
`timeout-minutes` is 40, above the 30-minute ceiling (`sonarcloud-shipped-mode.test.ts`).
Behaviour after the wait is unchanged: still analysing blocks with the re-run command, never posted
only warns.

The retry is re-running this one job: its summary
prints `gh run rerun <run-id> --job <job-id>`, which re-runs the gate too (`--failed` re-runs it
only when a job it depends on failed, not because it warned). Main pushes are not gated (`deploy.yml`: SonarCloud must not hold
back a release).

| SonarCloud on the head                   | Switch in ci.yml             | Message                                                        |
| ---------------------------------------- | ---------------------------- | -------------------------------------------------------------- |
| success                                  | none                         | passes                                                         |
| failure (the newest run with a verdict)  | `SONARCLOUD_GATE_ON_FAILURE` | quality gate failed                                            |
| newest run cancelled, neutral, timed out | `SONARCLOUD_GATE_ON_FAILURE` | did not pass: its result is not success                        |
| analysis still running after the wait    | `SONARCLOUD_GATE_ON_FAILURE` | still analysing; re-run this job when it finishes              |
| no run, under 20 min (after the wait)    | `SONARCLOUD_GATE_ON_MISSING` | not started yet; re-run when it posts                          |
| no run, 20+ min                          | `SONARCLOUD_GATE_ON_MISSING` | SonarCloud skipped this commit; not a finding against the code |

Each switch is `block` or `report`; any other value blocks. A run without a verdict (cancelled,
still running) never hides an earlier completed failure on the same head. An API failure fails
closed unless both switches are `report`, and then the warning says the result is unknown. A
failed read of the comments loses only the exception: the job still decides on the SonarCloud
result it read, and says the comments could not be checked.

The 20 minutes (`SONARCLOUD_GATE_START_WAIT_SECONDS`) are counted from when SonarCloud's chance to
run began: the later of the push (GitHub's creation of the SonarCloud check suite; when there is no
suite, this workflow run's `created_at`, which a re-run does not reset) and the PR's creation (a
head pushed before its PR was opened is analysed when the PR opens). A run that started is given
20 minutes from its own start to finish. N exceeds the measured maximum of each leg on its own
(start 878 s, duration 885 s); it is not meant to be their sum, and halving it would cut into both.

**Exception.** An agent-written PR conversation comment, `SonarCloud exception: never ran` or
`SonarCloud exception: finding incorrect`, with `Commit: <full head SHA>`; the format and the rules
for agents are in the staging reference (`.agent-instructions/reference/rules/13-staging-verification-full.md`,
"SonarCloud exception"). What the job checks: the marker is the comment's first line (a fenced,
quoted or embedded example never counts); the author is a user with `write`/`admin`
permission or an allowed app account (`SONARCLOUD_EXCEPTION_BOTS`, default `simple-agent-manager`,
shared by every agent); nobody else edited it; it is not hidden; it names the exact head; "never
ran" only when SonarCloud produced no verdict: no run 20 minutes after it could start, or a run
without a result 20 minutes after that run started (a live result always wins); "finding
incorrect" only on a failed result whose latest SonarCloud analysis is the head, with a line of its
own per failed condition and a line for every finding, named once by issue or hotspot key (findings with one cause may share a line, `KEY1, KEY2: reason`), behind a rating or hotspot condition (read from
SonarCloud's public API: `project_pull_requests/list`, `qualitygates/project_status`,
`issues/search`, `hotspots/search`), each reason at least `SONARCLOUD_EXCEPTION_MIN_REASON_CHARS`
(40) characters ("never ran"'s `Reason:` too), no two lines alike. Prose lines are ignored; only the
keys SonarCloud reports must appear exactly once. A condition whose findings the job cannot list is refused rather
than accepted on one line: a metric that is neither mapped to findings nor a coverage or
duplication metric, a failed rating with no open findings returned, or more than 500 findings.
Comment lines are parsed in linear time, since anyone can comment. Only the newest 100 PR comments
are read. Whether a reason is true is left to the reader: the job prints the
whole comment, quoted, with workflow commands suspended while it prints. Labels and the PR body
are never read.

Other overrides, all with code defaults: `SONARCLOUD_APP_ID`, `SONARCLOUD_APP_SLUG`,
`SONARCLOUD_CHECK_NAME`, `SONARCLOUD_API_URL`, `SONARCLOUD_PROJECT_KEY`
(default: `sonar.projectKey` in `sonar-project.properties`), `SONARCLOUD_API_TIMEOUT_MS`,
`SONARCLOUD_API_ATTEMPTS`, `SONARCLOUD_API_RETRY_DELAY_MS`.

### Measurements (2026-12-29)

- Last 100 merged PRs (merged 2026-12-25T23:00Z to 2026-12-29T13:01Z), merged head: 84 success,
  14 failure (13 `new_security_rating`, 1 `new_duplicated_lines_density`), 2 no result.
- 1,152 PR pushes 2026-12-20..29: 292 (25%) never analysed. The skip rate did not rise with load,
  an analysis already running on the PR, or file type; skips cluster in time (P(skip | previous
  push skipped) 0.49 against 0.25), and the next push on the same PR was analysed 43% of the time.
- 860 analyses: start lag median 17 s, p99 838 s, max 878 s; duration median 497 s, p99 879 s.
- SonarCloud's last analysis of `main` is 2026-12-15.
- Open ready PRs at the time: 6 success, 5 no result, 0 failure.

`SONARCLOUD_GATE_ON_FAILURE` is `block`; `SONARCLOUD_GATE_ON_MISSING` is `report`
(`sonarcloud-shipped-mode.test.ts` pins both and drives the gate with them). The gate first
shipped with both on `report` (project policy f9ae7f88). Blocking on failure would have stopped
14 of the last 100 merges, every one an instance of the incident class (a red result merged);
each such PR now needs a fix or an accepted "finding incorrect" exception (a PR comment and a
re-run of the job; no push). `ON_FAILURE` also fails closed on an analysis still running after the verdict wait, a run
without a verdict and an unreadable result: each clears by re-running the job once SonarCloud has a
verdict, because an analysis nobody has seen may still end red. Blocking on a missing
result would stop about a quarter of pushes until a "never ran" exception, so it stays a warning
(idea 01MB12PSTTZ6ZQ5RFVAN1V8SGY). Before blocking on a missing result, note the job has no
repository guard: a fork without SonarCloud would see every ready PR as missing.

**A PR whose CI has no `SonarCloud on PR head` job.** The job runs from the workflow in the PR's
merge ref (`refs/pull/N/merge`). A run, and any re-run of it, keeps the workflow its merge ref had
when the run started, and a body edit does not rebuild that ref. So a PR whose last run started
before the job existed (#3383, 2026-12-29T18:57Z) passes its required check without the gate.
Such a PR needs the job before merge: update the branch or push, which rebuilds the merge ref and
runs the job; or, when a push would cost more than it gives, run the job's script from a `main`
checkout (the PR's own branch may not have it) on the PR's head with the shipped switches, and quote
its verdict in a PR comment:
`SONARCLOUD_HEAD_SHA=<head> SONARCLOUD_PR_NUMBER=<n> SONARCLOUD_PR_CREATED_AT=<PR createdAt>
GITHUB_REPOSITORY=<owner/repo> SONARCLOUD_GATE_ON_FAILURE=block SONARCLOUD_GATE_ON_MISSING=report
pnpm quality:sonarcloud-head` (a GitHub token in `GITHUB_TOKEN`; #3380 is an example).

Limits. The job runs on `pull_request` with the PR's own code, so a PR can edit this script, its
switches or the project key; review catches that, as for every CI job. A pass is read once: a later
SonarCloud result, or a hidden exception, counts on the next run of the job.

## Agent instruction delivery and budget

`pnpm quality:agent-context-budget` reports what each agent harness loads and when. The
model is in `scripts/quality/agent-instructions.ts`:

- Claude Code loads `CLAUDE.md` and every `.claude/rules/*.md` without `paths` frontmatter
  at launch. A rule with `paths` loads when a matching file is read, written or edited.
- Codex loads the root `AGENTS.md` at launch (32 KiB cap) and nothing else by itself.

`--check` runs in the Code Quality Checks job. It fails when:

- a `paths` pattern matches no file, or uses syntax outside the supported subset;
- a rule names source files outside its own scope, or a source file names a rule that
  does not load for it (the rule was left behind by a code move);
- two rule files are copies, or a rule file sits outside the root `.claude/rules/`;
- the set of launch rules differs from `launchRules` in
  `scripts/quality/agent-context-budget.json`, so a rule cannot leave launch context
  without a reviewed edit to that list;
- a workspace directory has path-scoped rules and no `AGENTS.md`, or an
  `AGENTS.override.md` would replace one for Codex;
- a Claude Code or Codex hook entry is malformed, names an unknown event, or all hooks
  are disabled (both harnesses skip such entries without an error), or a hook runs a
  script that does not exist;
- a generated rule index is stale, or a size ceiling in the budget file is exceeded.

`--write` regenerates the rule index in `.claude/rules/00-rule-routing.md`, the launch-rule
list in the root `AGENTS.md`, the "Rules for this directory" section of each nested
`AGENTS.md`.

`pnpm quality:agent-tooling:test` (Code Quality Checks) runs the instruction model tests
and the Codex hook-config checks, and drives the Stop gate below through the real script
against fixture repositories.

What the check does not prove: that a rule's scope is complete for code that never names
it, that Codex opens the rules its `AGENTS.md` lists, or that an agent follows a rule it
has loaded.

The static model is only as good as its match with the harness.
`.claude/hooks/log-instructions-loaded.sh` records every instruction file a Claude Code
session loads in `.tmp/instruction-loads/<session>.jsonl`. Compare a session with the model:

```bash
pnpm quality:agent-context-budget --observed .tmp/instruction-loads/<session>.jsonl \
  --accessed apps/api/src/index.ts,packages/project-data/src/do/index.ts
```

A mismatch means the model is wrong about the harness. Use a fresh session: a rule that
was already in context at launch is not loaded a second time when its `paths` match. An
empty log, or one without `session_start` entries, is reported as a mismatch; pass
`--lazy-only` to compare lazy loads alone.

## Agent hooks

### Test-quality Stop gate

`.claude/hooks/verify-test-quality.mjs` runs at the end of every Claude Code turn
(`.claude/settings.json`; observed firing in a fresh session, idea 01M7H32EK6S4E31EHWVSJSENR5)
and every Codex turn (`.codex/config.toml`; see "Codex hooks" below). It reads every change on the
branch (commits since the merge base with `origin/main`, staged, unstaged and untracked
files) and reports two classes:

| Class                      | Meaning                                                                                                                                                                        | Delivery                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| `untested-boundary-change` | API routes, services, Durable Objects or scheduled code, worker-package `src`, web data hooks, or VM agent server code changed, and no test in the tests that cover it changed | feedback: once per session and set         |
| `shallow-test`             | a changed test is mostly empty mocks (`mockResolvedValue({})`) with no realistic state                                                                                         | block: repeats while open, at most 3 times |

Measured on the last merged PRs as they landed (2026-11-16): `untested-boundary-change`
flagged 2 of 80 (4 of 300); one was a pure move with existing coverage (#2733), the other
a web hook changed without a web test (#2774). With a false positive in half the hits, it
is feedback: the turn continues once with the findings, and the agent adds a test or says
why none is needed. `shallow-test` flagged 0 of 300, so it blocks, capped so a false
positive can never trap a session. Revisit both with fresh measurements before changing
`FINDING_MODES`. Coverage is judged per area, not per file: any changed test in the area's test locations
(for `apps/api` that is `apps/api/tests/` and colocated tests) counts for every changed
source file in it. The gate cannot prove a test is a vertical slice; review still decides
that (`.claude/rules/35-vertical-slice-testing.md`).

### Codex hooks

Codex runs repository hooks (`.codex/config.toml` or `.codex/hooks.json`) only for a
trusted project, and only hook definitions that have themselves been trusted by hash, which
normally takes an interactive `/hooks` review. codex-acp already marks the session's roots
as trusted projects, so the repository's `.codex/` layer loads; SAM's vm-agent supplies the
missing hook trust: `CODEX_CONFIG`, which codex-acp passes to every app-server thread,
carries `bypass_hook_trust: true` (`buildCodexACPManagedConfigEnv` in
`packages/vm-agent/internal/acp/session_host_agent_config.go`; decision: SAM idea
01M7J0TXAHGRY8CWA7Y7SJZAK0). Before that change no repository hook ran in a SAM Codex
session (probe task 01M7HZ6Q1EVPVPCBN00AM3WN8A).
`TestCodexRunsRepositoryHooksWithSAMConfig`
(`packages/vm-agent/internal/acp/session_host_codex_repo_hooks_process_test.go`) runs the
real codex-acp and Codex CLI with that config against a synthetic model; set
`SAM_CODEX_ACP_ADAPTER` and `SAM_CODEX_CLI` to run it.

Two hooks are configured for Codex:

- `.codex/hooks/rule-context.mjs` (SessionStart and PreToolUse on `Bash` and `apply_patch`)
  adds the bodies of the path-scoped rules that govern the files a tool call touches, most
  specific scope first, capped per call (`SAM_CODEX_RULE_CONTEXT_MAX_BYTES`, default 40,000
  bytes, below the handler's `additionalContextLimit`), and names the rules it had no room
  for. The first write to files whose rules were never delivered is refused once with the
  rules attached. Deliveries are logged to `.tmp/instruction-loads/codex-<session>.jsonl`.
  It reads `.codex/hooks/rule-scopes.json`, which `--write` generates from the instruction
  model, so it runs without `node_modules`.
- The test-quality Stop gate above.

`--check` validates every Codex hook entry against the current schema, so a malformed one
(like the flat `[[hooks.Stop]]` that held no handler) cannot come back unnoticed.

## Rule 73: optional fields must not overwrite on absence

`pnpm quality:go-optional-fields` (`scripts/quality/go-optional-fields/`, Go standard
library only, blocking in Code Quality Checks) walks every Go package in the repository.
An options value is a parameter or receiver whose struct type ends in `Opts`, `Options`,
`Opt`, `Patch` or `Override(s)`, a variadic of such a type or named `opts`/`options`, and any
`opts[i]` or local bound from one. The check reports a non-string scalar field (bool,
integer, float, `time.Duration`, or a named type over one) of such a value written onto
existing state, directly or through an expression (`!o.F`, `time.Duration(o.F)`), or in a
struct literal replacing a value (`*r = R{F: o.F}`), when no enclosing `if`, `case` or
early-return condition checks that it was supplied (a mention of the field or a presence
flag such as `HasF`; else and default branches and `if o.F != r.F` do not count), or when
the only check is the field's own truthiness. Writes onto a local the function builds itself
are construction; a local stops counting as built when it is loaded, passed to a call, has
its address taken or is written through. `//sam:optional-field-ok <reason>` opts a
statement out. Not covered: writes through helper calls, options types from another
package, and struct literals stored into maps (usually creates). `main_test.go` pins each
shape with `// want` annotations in `testdata/`, including every variant a Go review of the
first version found.

Measured 2026-11-16: 0 findings on the tree (323 Go files, 16 functions taking options).
Across 25 commits sampled from February to November 2026 the only finding was the
original incident (`runtime.Lightweight = opt.Lightweight`), at every sampled commit from
2026-03-16 until its fix in #2055. That is why it started blocking rather than advisory
(policy f9ae7f88). There is no TypeScript counterpart: strict null checks reject the
direct form, and the remaining forms (`patch.x ?? false`, spreads) are also how records
are created, so a lint would be mostly noise.

## Large binaries

`pnpm quality:large-binaries` (`scripts/quality/check-large-binaries.ts`, policy in
`scripts/quality/large-binaries.json`) is blocking in the Secret Scan job on pull requests. It
diffs `merge-base(origin/<base>, HEAD)..HEAD` with rename and copy detection and takes git's own
binary classification (`--numstat` reports `-`). A binary that the PR adds, or grows, is a finding
when it is larger than `maxBytes` (500 KB; `SAM_LARGE_BINARY_MAX_BYTES` overrides it for one run and
an unusable value fails closed), or when it sits under an `evidencePaths` pattern (`tasks/`, `docs/`,
`.pr-evidence/`, any `evidence/` directory, Playwright screenshot directories, installer review
captures) at any size. `allowedPaths` (brand assets, fonts, `apps/web/public`, test fixtures) wins
over both. Moving or shrinking a file is never a finding.

The incident: by 2026-12-13 tasks had committed about 250 MB of verification screenshots
(`tasks/evidence`, `.pr-evidence`, `docs/evidence`, `docs/notes`), plus 43 MB of PNG fallbacks for
website screenshots that were already served as WebP. Screenshots now go to the SAM project
Library (`.claude/rules/17-ui-visual-testing.md`).

Measured 2026-12-13 over the 400 first-parent commits of `main` ending at 472c847c7: 314 binary
additions or changes examined, 9 commits flagged, 63 findings. 59 were evidence screenshots
(`tasks/evidence`, `.pr-evidence`, `docs/evidence`, the tunnel experiment) and 4 were website PNGs
over 1 MB. Every finding is the incident class, so the check started blocking rather than advisory
(policy f9ae7f88). The test `keeps every legitimate binary in the current tree within policy` keeps
the tree itself at zero findings.

## API Worker bundle

`pnpm quality:worker-bundle` (`scripts/quality/check-worker-bundle.ts`, ceilings in
`scripts/quality/worker-bundle-budget.json`) bundles `apps/api` the way a deploy does (a Wrangler dry
run; nothing is uploaded and no container image is built) and checks two numbers. It needs the
workspace packages built and takes about 10 seconds.

- `maxBytes`: every isolate keeps the whole bundle source in its 128 MB heap and parses it before its
  first request. The ceiling is about 5% above the size when it was set. Raise it in the PR that needs
  it, and say what was added.
- `maxWideCharacters`: V8 stores source at one byte per character, but at two bytes for the whole file
  as soon as one character is above U+00FF. **The bundle still has 26, so it still costs two bytes per
  character** (about 35 MB per isolate). The ceiling only stops the count from growing; memory falls,
  by about half of that, when it reaches 0. Minification strips comments and esbuild escapes strings,
  so what is left are regular expressions, which it copies as written: 4 are ours and 22 are in
  dependencies (`tokenx`, `@mastra/core`, `isomorphic-git`). Write such characters as `\uXXXX`. The
  check prints the surroundings of each one.

Measured 2026-12-25 in workerd: heap after start 106 MB unminified, 61 MB minified. It starts advisory
(`continue-on-error` in Build and Type Check, policy f9ae7f88) until its noise on real PRs is known.

## No secret readback in CI code (policy 795e72a6)

`pnpm quality:no-secret-readback` (`scripts/quality/check-no-secret-readback.ts`) is blocking in
the Secret Scan job. It scans every `.yml`, `.yaml`, `.sh`, JS/TS file and Dockerfile under
`.github/`, `scripts/` and `infra/`, except JS/TS tests (`*.test.*`, `*.spec.*`, `__tests__/`, `fixtures/`) and itself; shell
`test-*.sh` scripts are scanned because workflows run some of them. Comment-only lines are skipped, apart from a tracing shebang on line 1. In shell, YAML and
Dockerfiles only `#` starts a comment (a leading `*` there is a glob or a `case` pattern such as
`*) env ;;`); in JS/TS a block comment that ends on the line does not hide the code after it. Rules apply to logical lines, so
a split statement counts: shell `\` continuations in every file type, and JS/TS method chains
(`crypto.subtle` followed by `.decrypt(` on the next line) are joined. A finding is reported at the
statement's first line.

It reports five kinds of finding:

- `show-secrets`: `--show-secrets`, any `showSecrets` other than `showSecrets: false`, and
  `pulumi config get`.
- `state-export`: `pulumi stack export` (flags anywhere on the command, `$PULUMI`-style binaries,
  and argument lists such as `pulumi('stack', 'export')`), `--show-ids`, the Automation API's
  `exportStack(`, and any Pulumi `--diff`. A `random.RandomId`'s resource id is its raw generated
  bytes, in plain text in state: an export or `--show-ids` puts it in the runner, and a diff that
  deletes or replaces the resource prints it. List resources with
  `scripts/deploy/pulumi-stack-urns.sh` instead. A marker cannot excuse this rule. Added
  2026-11-26. On that tree (346 files, 68,104 lines) it reported the nine `pulumi stack export`
  calls in `teardown.yml` and `pulumi-state-repair.yml`, the dry-run `pulumi preview --diff` in
  `deploy-reusable.yml`, `pulumi-state-repair.yml` and `installer-engine.ts`, all changed in the
  same PR, and nothing else.
- `decryption`: `subtle.decrypt(` or `subtle['decrypt'](`, `createDecipher(iv)(`,
  `require(...).decrypt*`, and any import, re-export or dynamic import that names `decrypt*` or
  loads the API's `services/encryption` module, including multi-line imports and inline JS in
  YAML.
- `xtrace`: `set -x` in any flag cluster or position (`set -euxo`, `set -e -x`), `set -o xtrace` or
  `bash -o xtrace`,
  a `-x` shebang, and, in shell and YAML only, `bash -x`, `SHELLOPTS=…xtrace`, `BASH_XTRACEFD` and
  `trap … DEBUG`.
- `env-dump`, in shell, YAML and Dockerfiles only: `env` with no command (options such as `-0`
  or `-u NAME` allowed), `printenv`, and a bare `export`, `declare` or `typeset` (flags allowed,
  no names) at the start of a command, including `run: env`, `RUN env`, and a subshell or
  command substitution such as `echo "$(env)"`.

The shell-only rules never apply to JS/TS, so code such as `value || env` is not reported.

A legacy line that cannot go yet is accepted only when all of these hold:

- it is a `show-secrets` finding (a decryption, trace or dump is never excused);
- it carries `# sam:secret-readback-allowed <task>` on the same line or the line directly above;
- `ALLOWED_LEGACY_READS` in the checker pins that file and task together;
- the task is still open, under `tasks/backlog/` or `tasks/active/`.

A marker that fails any of these makes the line a finding, and the marker itself is reported.
The list lives in `scripts/quality/secret-readback-allowlist.json`. Since 2026-11-26 it is empty: `scripts/deploy/configure-secrets.sh` no longer reads
installation keys back from Pulumi (they live only in the API Worker, `scripts/deploy/installation-keys.ts`).
Every value that read returns is masked before any other use.

It runs in the Secret Scan job, which has no path filter, so every pull request and every
canonical `main` push runs it, whatever the change touches.

### Measurements (2026-11-17)

- Current tree: 206 files and 42,024 lines scanned, 0 findings, 1 tracked read.
- History: 25 first-parent commits on `main`, sampled evenly back to 2026-06-11. Every finding was
  a real instance of the class, and there were no false positives:
  - the `configure-secrets.sh` readback;
  - the three `set -euxo pipefail` in `devcontainer-cache-experiments.yml`;
  - `set -eux` in a fixture Dockerfile;
  - at the newest sample (2026-11-17, before this fix), also the staging2 bootstrap's
    `--show-secrets` read and its `crypto.subtle.decrypt`.

  The patterns added after review (YAML `run:` forms, shebangs, `pulumi config get`, SHELLOPTS,
  `trap DEBUG`, dynamic imports, Dockerfiles and logical lines) found nothing new in the same
  sample. Because there were no false
  positives, the check was blocking from the start (policy f9ae7f88).

### How the tests prove it

- They reintroduce the staging2 bootstrap step, its decrypt helper and its multi-line import, and
  include negative controls for nearby shapes.
- Each guard was deleted once and the tests went red: every pattern, the import pass, the comment
  skip, the shebang check, the shell-only gate, the open-task check, the file pinning, Dockerfile
  matching and logical-line joining.
- A test also requires every pattern to be the only match for at least one reintroduced line.

## Runtime workflow state

`pnpm quality:runtime-state-files` rejects committed or staged `.do-state.md` and
`.workflow-state.md` files, including nested files. Both names must stay untracked and
unignored so ordinary snapshot staging saves them. The regression test uses `git add --all`
without force-adding either file, then restores the tree and checks its contents. Staged
removal of accidentally committed state is allowed. Git-ignored `.tmp/` is excluded from
sleep saves; put scripts needed after a wake in `~/keep` or the Library.

The guard executes `/usr/bin/git` directly instead of searching inherited `PATH`.
For another installation, set `SAM_GIT_BINARY` to the absolute path of a trusted Git
executable, for example `SAM_GIT_BINARY=/opt/homebrew/bin/git pnpm check:fast`.
Relative paths are rejected. This is a developer/CI script setting, not a deployment secret.

## Workspace and template coverage

`scripts/quality/workspace-quality-coverage.test.ts` proves that every pnpm workspace has the
intended lint and type/template-validation scripts. Astro templates use `astro check`; they are
not described as TypeScript compiler coverage. `tools/og-image` uses its scoped TypeScript
configuration.

## Supply-chain checks

- `pnpm quality:direct-dependency-evidence` requires authoritative evidence for direct npm and Go
  manifest changes. Its checked-in snapshot makes staged, unstaged, and untracked manifest
  changes visible to the same policy.
- `pnpm quality:gitleaks:current` and `pnpm quality:gitleaks:pr` run Gitleaks against the current
  tree and PR range. Both modes accept only exact, unredacted, expiring digests from the reviewed
  baseline, so a formatting-only touch to a known marker does not require history rewriting while
  changed bytes remain blocking. Public logs expose counts and disposition only; secret-like
  findings and full-history evidence remain private.
- `pnpm quality:govulncheck-diff` blocks locally changed Go modules and uses the locked tool module
  in `scripts/quality/govulncheck-tool/`.

Scanner jobs install the frozen lockfile without lifecycle scripts, and CI passes explicit scanner
binary paths to the wrappers. Do not publish scanner reports, hashes, advisories, or candidate
secret material in logs, PR text, or public issues.

## Cloudflare usage estimates

`pnpm quality:cloudflare-cost` is an on-demand production cost audit. It reads Cloudflare Analytics
with `CF_PRODUCTION_DEBUGGING_TOKEN` and `CF_PRODUCTION_ACCOUNT_ID`, prints daily usage plus a
recent-rate monthly projection, and labels the result as a usage-derived estimate rather than an
invoice line. By default the window ends at the last complete UTC day so a partial current-day bucket
does not dilute the recent-rate projection; pass `--end-date=YYYY-MM-DD` for an explicit same-day
read. The script fails closed when credentials are absent, when Cloudflare GraphQL returns errors,
or when a dataset reaches the query limit and might be partial.

The query, the list prices and the analysis live in `packages/shared/src/cloudflare-cost/`, shared
with the API Worker's daily snapshot behind the Cloudflare card on Admin → Health & cost
(`apps/api/src/services/cloudflare-cost-snapshot.ts`), so both report the same numbers. Workers
requests exclude tail-worker invocations (`eventType = tail`); their CPU time is counted.

Metric choices are deliberate:

- Durable Objects duration uses `durableObjectsPeriodicGroups.sum.duration` ("Sum of Duration -
  GB*s"). It never uses `durableObjectsInvocationsAdaptiveGroups.sum.wallTime`, which is a latency
  metric and diverges sharply for hibernating WebSocket objects.
- Durable Object request counts use `durableObjectsInvocationsAdaptiveGroups.sum.requests`; tail
  worker invocations are not counted as request billing.
- Durable Object row/storage metrics use `durableObjectsPeriodicGroups.sum.rowsRead`,
  `rowsWritten`, `storageReadUnits`, and `storageWriteUnits`.
- Workers AI uses `aiInferenceAdaptiveGroups.sum.totalNeurons` and applies the daily Neuron
  allowance before estimating dollars.
- R2 storage uses `r2StorageAdaptiveGroups.max.payloadSize` plus metadata bytes, D1 uses
  `d1AnalyticsAdaptiveGroups.sum.rowsRead` / `rowsWritten` and
  `d1StorageAdaptiveGroups.max.databaseSizeBytes`, and Containers memory uses
  `containersUsageAdaptiveGroups.sum.allocatedMemory`.

Use `--max-usd=<n>` when the audit should fail a local guard. The default is report-only.

## Rollback switches

Each layer is independently reversible:

- keep or restore ESLint as the complete authoritative layer and leave Oxlint report-only;
- disable the blocking `sam/*` rules without changing the independent type-boundary ratchet;
- remove a leaf invocation from CI or `check:fast` without changing application runtime;
- disable an individual supply-chain job without publishing or accepting its findings as a new
  baseline.

Never remove the current authoritative path until its replacement has passed the documented
parity and rollout gates.

### ProjectData row writers (optional cost attribution)

Run `pnpm exec tsx scripts/quality/check-project-data-rows.ts` with
`CF_PRODUCTION_DEBUGGING_TOKEN`, `CF_PRODUCTION_ACCOUNT_ID`, and `CF_ROW_USAGE_SERVICE`
(the deployed API Worker name). Optional `CF_ROW_USAGE_PROJECT_ID` scopes one project.
It queries Workers Observability calculations for the last complete UTC day, sums each
ranked log slot grouped by its operation label, and merges labels across slots. Up to
33 bounded read-only queries are made; failed, malformed, or missing telemetry prints
`not available`, never zeros. This supplements `pnpm quality:cloudflare-cost`; it does
not replace billed analytics or invoice reconciliation.

The source is one `project_data.row_usage` log per active ProjectData object per reporting
window, with `labels.rank0` through `labels.rank32` (32 named labels plus `other`), ranked
by rows written. `droppedLabelCount` discloses labels merged into `other`. The admin
setting `operations.projectDataRowUsageIntervalMs` defaults to 15 minutes and refreshes
at object initialization and after flush. Accounting is memory-only: eviction loses an
unfinished window, and platform log sampling/retention can reduce coverage. Cursor reads
continued after another statement may be undercounted. Treat these as attribution of
observed work, not a complete billed-usage ledger.
