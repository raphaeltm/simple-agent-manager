# Expand CodSpeed coverage

> **Reconciliation 2026-12-21 (weekly queue audit): SHIPPED, archived.** PR #3145 merged
> 2026-12-15 (`ci: benchmark chat reconnects, task recovery and streaming with CodSpeed`).
> `.github/workflows/codspeed.yml` now runs on every `main` push (no path filter) and path-filters
> PRs, as planned. Every checklist item was already ticked. The parseCompose noise item stays in
> `tasks/backlog/2026-10-24-codspeed-parsecompose-noise-and-stale-baseline.md`.

Preflight (CI config, cross-component tests and docs). The existing workflow
runs five shared benchmarks. Eight recent PR reports used a fallback base.
Use every main push for baselines and keep PRs path-filtered. No runtime,
deployment, credentials or branch protection changes. Scope OIDC write
permission to the two CodSpeed jobs. Fixed sizes are synthetic test inputs.
See [Vitest](https://codspeed.io/docs/benchmarks/nodejs/vitest)
and [Go](https://codspeed.io/docs/benchmarks/go).

The workflow calls Vitest with the shared plugin. Exercise the same
mergeMessages call as useSessionTranscript, selectStuckTaskCandidates with
in-memory migrated SQLite, and collectStreamTokenUsage with in-memory events.
Go testing benchmarks use the agent's real functions and a separate manual
wall-time job. Validate output so skipped work cannot look like a win.

- [x] Verify existing CI reports, build dependencies and Go test compilation.
- [x] Cover chat reconnects, task recovery and streaming accounting.
- [x] Exercise agent throughput with the Go runner.
- [x] Verify workflow triggers, benchmark discovery and results. Document local use.

Local validation on Node 22 and Go 1.26.12 with CodSpeed 5.8.1 and uploads
disabled produced 10 distinct CPU simulation records and 5 Go wall-time
records. The container lacks systemd-run. Local Go collection used
`CODSPEED_ISOLATION=false CODSPEED_PROFILER_ENABLED=false` and the installed
Go runner on PATH. This verifies discovery, not timing stability. No change
to hosted runner isolation. The Go benchmarks also passed with the race
detector. CI routing tests failed on the old main path filter and passed
after the change (49 tests). ESLint, formatting, secret-readback and type
boundary checks passed. Type-check benchmark sources separately for DOM and
Workers globals. A combined ad hoc check also picks up incompatible existing
Vitest coverage reporter types.

On [PR #3145](https://github.com/raphaeltm/simple-agent-manager/pull/3145),
CodSpeed reported five new and five unchanged simulation cases. The
[manual workflow](https://github.com/raphaeltm/simple-agent-manager/actions/runs/49581811445)
uploaded all five Go results. CodSpeed warned that elapsed times on shared
runners can vary. The PR used an older comparison commit because the exact
base had no successful run.

A second manual run on a different CPU replaced the PR check with a
[wall-time regression report](https://github.com/raphaeltm/simple-agent-manager/runs/152684164488)
even for unchanged workloads. Alternating the two session benchmark revisions
on the same machine gave median times within 2% over three runs each. Keep
hosted Go collection manual on main and compare branches locally.

Existing Compose noise investigation remains in
`tasks/backlog/2026-10-24-codspeed-parsecompose-noise-and-stale-baseline.md`.
