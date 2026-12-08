# Heartbeats carry no workspace memory, and declared budgets use nominal rather than real memory

## Problem

Two pre-existing memory-accounting gaps found while fixing
`tasks/active/2026-11-05-provisioned-node-rejects-its-own-task.md` (2026-11-08). Neither caused that
incident, which was on an empty node.

1. **No `workspaceMemory` in production heartbeats.** On 2026-11-08 every running production
   workspace node's `nodes.last_metrics` held only `cpuLoadAvg1`, `memoryPercent`, `diskPercent` and
   `creatingWorkspaces`, including node `01M6VXJTQ77Y0Q2P0Q89B3MJ2S` with 5 active workspaces. The
   vm-agent attaches `workspaceMemory` only when `collectWorkspaceMemoryMetrics()`
   (`packages/vm-agent/internal/server/health.go`) returns rows. Without it, admission credits no
   observed usage, so every running workspace on an occupied node is charged twice: once inside
   measured host use and once as its full reservation (`observedWorkspaceMemoryCredit()` in
   `apps/api/src/services/workspace-reservation-usage.ts`). Occupied nodes refuse co-tenants earlier
   than declared accounting would.
2. **Nominal vs real memory.** Declared budgets use the provider's nominal memory
   (`observed_provider_instance_memory_mb` = 4096 on a cx23). Cloud-init caps the workload slice at
   `MemTotal - reserve` (`packages/cloud-init/src/template.ts`, `sam-configure-docker-memory.sh`), and
   MemTotal is about 5–7% below nominal. So the workload slice is smaller than the budget admission
   hands out: on a cx23 with the 1024 MB reserve, admission allows 3072 MB but the slice is roughly
   2.7 GB.

## Context

Evidence query (production D1, 2026-11-08): `SELECT id, last_metrics FROM nodes WHERE status='running'
AND node_role='workspace'` returned no `workspaceMemory` key on any row. Debug with
`ops_node_logs` filtered on `Heartbeat workspace memory stats unavailable` (Debug level, so it may
need a temporary log-level change), and check `ContainerMode` and
`HEARTBEAT_WORKSPACE_METRICS_MAX_CONTAINERS` on a live node.

## Acceptance Criteria

- [x] Root cause found for the missing `workspaceMemory` (config, timeout, label discovery or schema)
- [ ] Production heartbeats of nodes with running workspaces include `workspaceMemory`, verified in D1
- Deferred by explicit scope: decide nominal versus observed MemTotal in
  `tasks/backlog/2026-12-08-nominal-vs-observed-vm-memory-budgets.md`; no budget change implemented.
- [x] Tests through the real heartbeat route and the real admission SQL

## Merged from `2026-11-04-heartbeat-workspace-memory-not-reported.md` (2026-11-09)

That file reported the same gap from staging: only 2 of 183 staging VM nodes had ever reported
`workspaceMemory` (latest 2026-09-08), and a lightweight workspace on node
`01M6M5908QESNY0EER04Q4WF5Z` heartbeated with no `workspaceMemory`. Suspects it listed: runtimes
with no `ContainerLabelValue` (lightweight workspaces?), the all-or-nothing `len(labelValues) > limit`
return, and Docker stats errors logged only at `slog.Debug`. The Nodes page
(`node-resource-model.ts`, `liveMemoryByWorkspace`) also depends on it.

- [x] Both a lightweight and a full VM workspace report `workspaceMemory`, with a test covering the
      lightweight case
- [x] A failure to collect is logged at a level visible in production, with the reason


## 2026-12-08 implementation (item 1 only)

### Preflight and data flow

Classification: cross-component-change, business-logic-change, infra-change, docs-sync-change.
Existing contract stays additive: Docker CLI → sysinfo bounded label discovery/stats →
`Server.sendNodeHeartbeat` → API heartbeat schema/`nodes.last_metrics` →
`workspace-admission-sql.ts` atomic reservation. No nominal/real memory budget change.
The node VM is the billable resource; this fixes workspace reservation credit on that node,
not billing event aggregation. No new services, credentials, or dependencies.

### Evidence and diagnosis

Production read at 07:58Z: a healthy current production workspace VM had two running
workspaces but no workspaceMemory. Its diagnostics successfully measured both containers;
a narrowly inspected debug package confirmed both have `devcontainer.local_folder` labels.
The filtered production stats-unavailable query was empty because the collector logs failures
at Debug. No production log-level or runtime mutation was performed.

The heartbeat default, including generated cloud-init, is 2s for discovery AND Docker stats.
On local real Docker 29.10.1 with a running Alpine container, repeated `stats --no-stream`
measurements took 2.004s. Two of three calls bounded at 2s timed out; a sample aligned with
Docker's previous sample completed in about 1.03s. This reproduces the timeout defect and
explains intermittent historical success; production Docker is 29.1.3. Production diagnostics
use a larger timeout and succeed. The exact production error was suppressed, so the diagnosis
combines the deployed default, valid labels, successful diagnostics and a real-Docker deadline
reproduction rather than claiming a captured production error.

Lightweight runtime upsert already populates ContainerLabelValue; retain that behavior and
cover it through runtime creation and actual heartbeat serialization.

### Implementation checklist

- [x] Reproduce sampling deadline loss before changing Go defaults/logging.
- [x] Add real heartbeat Go regression with lightweight/full runtime upserts and 2.1s CLI sampling.
- [x] Raise configurable default to 5s in Go and generated cloud-init; preserve explicit overrides.
- [x] Log bounded collection failures and discovery rejection reasons at production-visible levels.
- [x] Real API heartbeat route → SQLite D1 → atomic admission SQL regression, with absent control.
- [x] API regression discriminates: disabling SQL credit fails only reported-memory case.
- [x] Split nominal/real budget item into `tasks/backlog/2026-12-08-nominal-vs-observed-vm-memory-budgets.md`.
- [x] Complete local checks and specialist reviews.
- [x] Fresh staging VM agent release: no old nodes, deploy, new chat, heartbeat observations, cleanup.
- [x] Evaluate explicit hold: final staging Health Check passed; proceed through normal release gates.
- [ ] Merge and verify production new-agent heartbeats (postmerge gate).
- [x] Task-completion review then archive this record in PR.

### Rollout compatibility

Existing release resolver keys binaries and required version from the VM-agent release inputs.
This Go change rotates that identity naturally, no hardcoded SHA. Existing protocol accepts
missing optional observations conservatively; stale busy nodes keep work and are not reused.
Production verification must observe compatible agents during normal fleet turnover, without
restarting busy nodes or provisioning production fixtures.

### Validation results

Root lint, typecheck, build and test passed (41/41 test tasks on retry; 29,545 tests).
The first attempt encountered an unrelated web teardown error; focused control and complete retry passed.
Go race server/config/sysinfo passed; cloud-init 291 tests and API placement 107 tests passed.
Specialist reviews (Go, environment, docs, tests, constitution, Cloudflare) passed. Two Sonar
complexity findings were fixed and re-reviewed; final analysis has no issues. GitHub Codex
review found no issues. CodeRabbit skipped automatic review; trusted request failed at startup,
so the best-effort gate ended without repeated requests.

Staging2 deployment48018501410 passed including Health Check and smoke tests, so the
health-check-only hold does not apply. Cleared old own nodes before deployment, then started
a new project conversation. Fresh VM agent19759dc33 was independently verified; its running
lightweight workspace reported nonempty workspaceMemory in heartbeat lastMetrics and D1.
Playwright verified dashboard/projects/settings/chat and real agent output with no page errors
or API5xx. Full and lightweight runtime reporting are covered by the Go heartbeat test.
This artifacts repository falls back to lightweight even with full requested; no full-runtime
live verification is claimed. Sequential checks reused the same single VM, with no custom
resourceRequirements. Fixtures were archived, the VM deleted, and the temporary profile removed.

Task-completion review passed for code and live staging scope, with cleanup/release proof and
archive required before merge. Production observation remains an explicit postmerge gate;
older busy nodes must drain normally. Do not mark the production criterion complete before
ops_list_nodes observes workspaceMemory on new-agent running workspace nodes.

Cleanup: strict VM deletion finished successfully; own nodes API is empty and direct D1 confirms
no active VM nodes or fixture node row. Staging2 lease release48023803510 succeeded; holder is
null and queue empty. No staging VMs remain at rest.
