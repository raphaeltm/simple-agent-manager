# CPU saturation ceiling keeps lightweight setups off a node whose full build is CPU-bound

> **Reconciliation 2026-12-28:** Raphaël decided in a SAM chat on 2026-12-27 to keep the
> ceiling ("it might still cause problems so let's just let it be"). The first
> criterion is settled and the second does not apply. Only the refusal message remains.

## Problem

Since PR #3302 the VM agent starts a lightweight setup immediately, even while a full devcontainer
build holds the node's build slot. Placement does not agree on small nodes: the CPU saturation
backstop (`measuredAdmissionDiagnostic` in
`packages/scheduler-core/src/workspace-resource-capacity.ts`, `cpuThresholdPercent`, default 85,
`DEFAULT_NODE_CPU_THRESHOLD_PERCENT`) refuses any co-tenant on an occupied node whose 1-minute load
is at or above the ceiling. A devcontainer build saturates a 2-vCPU node, so a lightweight run is
refused there for most of the build. Unpinned, it goes to another node, which may mean provisioning
a VM. Pinned (`nodeId`), it fails with "Specified node lacks aggregate reservation capacity or fresh
safe telemetry".

## Context

Found during PR #3302 staging verification on 2026-12-27 (staging, GCP `e2-medium`, 2 vCPU / 4 GB).
The full workspace reserved 625 mCPU / 1152 MB, so the declared budget had room. At refusal the
node reported `cpuLoadAvg1` 2.2 (110%) and memory 23%. When the load was under the ceiling, the
lightweight setup on the same node started 6.1 s after creation while the full build still held
the slot, and was running before the full build finished.

Rule 74 deliberately keeps CPU as a saturation backstop "against under-declared workload bursts".
A devcontainer build is such a burst, but it is transient and belongs to a workspace in `creating`.
The refusal reason also names two conditions at once ("capacity or fresh safe telemetry"), which
rule 74 asks us to avoid.

## Acceptance Criteria

- [x] Decided 2026-12-27, the backstop stays: Decide (with Raphaël) whether a lightweight request may ignore CPU saturation caused by a
      `creating` full build on the node, or whether the current backstop stays.
- [x] Not needed, it did not change: If it changes: a divergence test (node saturated only by a building workspace admits a
      lightweight request) and a convergence control (saturation with no build in progress still
      refuses), both through the real admission path and the reservation SQL.
- [ ] Split the pinned-node refusal message so it names the one condition that refused
      (reservation budget vs. telemetry vs. CPU saturation).
