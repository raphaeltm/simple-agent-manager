# Expand CodSpeed coverage

Preflight (CI config, cross-component tests and docs). The existing workflow
runs five shared benchmarks. Eight recent PR reports used a fallback base.
Use every main push for baselines and keep PRs path-filtered. No runtime,
deployment, credentials, permissions or branch protection changes. Fixed
sizes are synthetic test inputs. See [Vitest](https://codspeed.io/docs/benchmarks/nodejs/vitest)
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
Vitest coverage reporter types. Hosted reporting remains unverified.

Existing Compose noise investigation remains in
`tasks/backlog/2026-10-24-codspeed-parsecompose-noise-and-stale-baseline.md`.
