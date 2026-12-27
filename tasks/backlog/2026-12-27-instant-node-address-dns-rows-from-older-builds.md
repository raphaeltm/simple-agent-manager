# Address and DNS rows written by older Instant nodes are not removed

## Problem

Since PR #3304 the heartbeat no longer records an address or creates/moves a backend DNS record for
an Instant (`cf-container`) node (`applyHeartbeatIp`, `apps/api/src/routes/node-heartbeat-ip.ts`).
Rows written before that change (`nodes.ip_address`, `nodes.backend_dns_record_id` and the
Cloudflare record) stay until the node itself is deleted. Nothing reads them for Instant traffic.

## Context

Found while closing out PR #3304 (task `tasks/archive/2026-12-27-agent-process-env-hardening.md`,
idea `01MATRZ4F0CXJC1EDZR7DK17CX`). Follow-up of task `01MAVV8TK8V0CPJ5QWZQHB9A0N`.

## Acceptance Criteria

- [ ] Count live Instant nodes that still carry an address or backend DNS record (production and staging)
- [ ] Either clear them through the existing node DNS deletion path (rule 75: tolerate an already
      deleted record) or record that node deletion cleans them soon enough
- [ ] VM nodes' address and DNS rows are untouched (control test)
