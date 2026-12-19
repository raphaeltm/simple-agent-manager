# Decide whether VM admission budgets should use observed MemTotal

## Problem

Split from item 2 of `2026-11-08-heartbeat-workspace-memory-missing.md`.
Provider nominal memory can exceed the guest's real MemTotal by about 5–7%.
Admission uses provider nominal memory minus the host reserve, while cloud-init caps
workload slices at MemTotal minus that reserve. The declared budget can exceed the
actual workload slice. Fixing heartbeat workspace-memory observations does not decide
which capacity figure should govern reservations.

## Research and scope

Inspect `resolveTrustedWorkspaceNodeCapacity`, `packages/cloud-init/src/template.ts`
(`sam-configure-docker-memory.sh`) and VM sysinfo memory reporting. One capacity policy
must govern provisioning and every final atomic admission path (rule 69).
This requires an explicit design decision before implementation.

## Acceptance criteria

- [ ] Decide nominal vs observed budget semantics, including fresh boot/missing telemetry.
- [ ] If observed capacity is selected, report MemTotal and use the same validated policy
      for provisioning, placement and final atomic admission.
- [ ] Regression covers provider nominal memory exceeding real guest memory.
- [ ] Verify rollout compatibility, staging provisioning, and conservative fallback.
