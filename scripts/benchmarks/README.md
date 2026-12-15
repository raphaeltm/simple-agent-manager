# CodSpeed benchmarks

[The workflow](../../.github/workflows/codspeed.yml) runs CPU simulation on each
push to main and on PRs touching the measured paths. Each main push gets its own
run so a burst of merges cannot cancel a queued baseline. PR updates supersede
older runs of the same PR.

From the repository root with the current Node 22 release, run the same suite locally.

```sh
pnpm install --frozen-lockfile
pnpm --filter '@simple-agent-manager/api^...' build
pnpm exec vitest bench --config scripts/benchmarks/vitest.config.ts --run
```

For local CPU simulation, prefix the last command with
`codspeed run --mode simulation --skip-upload --`. Vitest groups multiple
measurements under one test. Check the individual measurements in CodSpeed.

| Workload | What the benchmark measures                                                                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Shared   | Compose parsing and model catalog lookups                                                                                                                                |
| Chat     | Merge two 5,000-row windows with 100 overlapping rows, then separately apply 100 streamed updates                                                                        |
| Recovery | Execute 50 two-query pages using the production cursor and wraparound SQL on 18,200 in-memory tasks. Migrations, seeding and statement preparation happen before timing. |
| AI proxy | Account for the same 1,000 streamed events in 64-byte and 4,096-byte chunks, including stream consumption                                                                |

Use the existing query plan and Worker row-count tests for index and storage
budgets. Use browser traces for rendering. CPU simulation excludes network and
disk waits.

## VM agent

In Actions, select **CodSpeed → Run workflow**, choose **main** and enable
**Include experimental VM agent wall-time benchmarks (main only)**. This also
runs the simulation suite. The Go job skips other branches because a manual
upload on a PR commit replaces its simulation check. Compare elapsed times
only on matching hardware, and repeat before drawing conclusions. For a
branch comparison, run both revisions on the same machine with the module's
Go version using

```sh
cd packages/vm-agent
go test -run='^$' -bench=. -benchmem ./internal/acp ./internal/messagereport ./internal/resourcehistory
```

Each session update benchmark sends 100 chunks, drains one or four viewer
queues and checks delivery. Other cases fit oversized tool output, enqueue and
drain one in-memory SQLite batch, and read synthetic cgroup files.

## Adding a case

Place a `*.bench.ts` file here, import the production function, and check its
output on fixed inputs before timing it. Add the source paths to the workflow's
PR filter. Keep benchmark names stable so their history carries over.

Before acting on a regression, check the comparison commit and any
`unexpected-base` warning in the report. Repeat the same code and compare
the spread with a known slowdown before setting a threshold. A successful
workflow alone does not establish a reliable comparison.
