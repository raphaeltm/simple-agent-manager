# GCP providerless allocation recovery

## Problem
A GCP VM can boot and bill while its node has no provider_instance_id. Inventory-only recovery misses deployment ownership roles and strict teardown refuses non-Hetzner nodes.

## Preflight and research
Classes: business-logic-change, cross-component-change, external-api-change, security-sensitive-change, docs-sync-change.
Flow: GcpProvider.createVM inserts then polls and reads the instance before provisionNode persists its ID. A lost response/poll interruption leaves a requested allocation. recoverNodeAllocation hardcodes workspace labels even for deployment nodes. strict-node-providerless-reconcile refuses GCP before querying it.
Official API reference: https://cloud.google.com/compute/docs/reference/rest/v1/instances/get (checked 2026-12-01). Exact project/zone/name GET is unique; other providers use ID APIs and non-unique display names, so deterministic naming alone cannot establish absence.
Reuse design idea 01M6NXTF2RQ5QXHM7YZ4ZF0XBK: reconcile before another create, never fall through on uncertain absence. Preserve rule 56 ownership and incarnation fences. No new dependencies, configuration or infrastructure.
Existing incident lessons: rule 31 lifecycle CAS changes count; rule 71 stranded lifecycle visibility; rule 47 two-phase provider deletion and persisted backoff. Reuse normal two-phase teardown after adoption, avoiding a long synchronous GCP delete in cron.
SAM supplied the output branch/workspace; use it rather than an extra checkout. Existing task records cover this work; keep this detailed task in the output branch.

## Checklist
- [ ] GCP exact name/zone lookup with runtime validation and error controls
- [ ] Recover deployment role correctly; reconcile-first after lost create result
- [ ] Pinned credential strict lookup; record recovered ID with exact incarnation CAS
- [ ] Reuse normal guarded deletion and async operation receipts
- [ ] Exact not-found retires only past provisioning window; errors/ambiguity refuse
- [ ] Stored lifecycle decision for destroying VM found running and absence proof
- [ ] Real SQL tests through runNodeCleanupSweep plus provider HTTP boundary tests
- [ ] Document provider differences and behavior
- [ ] Specialist reviews, full relevant checks, CodeRabbit request/wait
- [ ] Green staging deploy and live one-small-GCP-VM test, confirm cleanup
- [ ] Archive related backlog only to extent resolved, PR notes on two ideas
- [ ] Merge/deploy; read-only production version and NULL-ID destroying/error query

## Acceptance / release constraints
All user acceptance criteria apply. No production resource mutations. One small GCP VM at a time. Never merge with red staging absent explicit parent-relayed Raphaël waiver from existing ask 01M8R81V4Q5376Y1TCTW1AQMZ6. Complete ideas only after deployment.
