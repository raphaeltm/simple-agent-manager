# GCP providerless allocation recovery

## Problem

A GCP VM can boot and bill while its node has no provider_instance_id. Inventory-only recovery misses deployment ownership roles and strict teardown refuses non-Hetzner nodes.

## Preflight and research

Classes: business-logic-change, cross-component-change, external-api-change, security-sensitive-change, docs-sync-change.
Flow: GcpProvider.createVM inserts then polls and reads the instance before provisionNode persists its ID. A lost response/poll interruption leaves a requested allocation. recoverNodeAllocation hardcodes workspace labels even for deployment nodes. strict-node-providerless-reconcile refuses GCP before querying it.
Official API reference: https://cloud.google.com/compute/docs/reference/rest/v1/instances/get (checked 2026-12-01). Exact project/zone/name GET is unique; all seven providers receive deterministic node names, but only GCP exposes that name as a unique zonal GET key; other adapters use provider IDs/UUIDs. Deterministic display names alone cannot establish absence.
Reuse design idea 01M6NXTF2RQ5QXHM7YZ4ZF0XBK: reconcile before another create, never fall through on uncertain absence. Preserve rule 56 ownership and incarnation fences. No new dependencies, configuration or infrastructure.
Existing incident lessons: rule 31 lifecycle CAS changes count; rule 71 stranded lifecycle visibility; rule 47 two-phase provider deletion and persisted backoff. Reuse normal two-phase teardown after adoption, avoiding a long synchronous GCP delete in cron.
SAM supplied the output branch/workspace; use it rather than an extra checkout. Existing task records cover this work; keep this detailed task in the output branch.

## Checklist

- [x] GCP exact name/zone lookup with runtime validation and error controls
- [x] Recover deployment role correctly; reconcile-first after lost create result
- [x] Pinned credential strict lookup; record recovered ID with exact incarnation CAS
- [x] Reuse normal guarded deletion and async operation receipts
- [x] Exact not-found retires only past provisioning window; errors/ambiguity refuse
- [x] Stored lifecycle decision for destroying VM found running and absence proof
- [x] Real SQL tests through runNodeCleanupSweep plus provider HTTP boundary tests
- [x] Document provider differences and behavior
- [ ] Specialist reviews, full relevant checks, CodeRabbit request/wait
- [ ] Green staging deploy and live one-small-GCP-VM test, confirm cleanup
- [x] Retain broader backlog residual scope; PR notes posted on both ideas (completion waits deployment)
- [ ] Merge/deploy; read-only production version and NULL-ID destroying/error query

## Acceptance / release constraints

All user acceptance criteria apply. No production resource mutations. One small GCP VM at a time. Never merge with red staging absent explicit parent-relayed Raphaël waiver from existing ask 01M8R81V4Q5376Y1TCTW1AQMZ6. Complete ideas only after deployment.

## Provider comparison (code inspected)

All providers receive `node-<lowercased node ID>`; their sanitizers preserve that shape.

| Provider     | Exact read interface                  | Why this PR does not infer absence from the name                                                        |
| ------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| GCP          | project + zone + unique instance name | Supported by new getVMByNameInLocation; structured not-found required                                   |
| Hetzner      | /servers/{numeric ID}                 | Names are not the GET key; existing complete label inventory can adopt but cannot prove create finality |
| Scaleway     | zone + server UUID                    | list/get suppress zonal404; existing provider-existence code explicitly cannot prove absence            |
| Vultr        | instance UUID                         | Label/hostname is display metadata; requires complete account inventory rather than exact-name GET      |
| DigitalOcean | droplet numeric ID                    | Name is display metadata; requires complete account inventory rather than exact-name GET                |
| UpCloud      | server UUID                           | Hostname/title is display metadata; requires complete inventory stable across page walks                |
| Infomaniak   | regional Nova server UUID             | Name is display metadata; client covers one region; first-page list may be incomplete                   |

The existing `ListVMsOptions.requireComplete` contract supports ID-existence checks but is not a unique name lookup. This PR adds no unsupported capability claim or age/retry-based empty-list retirement. The two broader backlog tasks retain their residual scope.

## Validation notes

- Deployment role-only surgical revert: the new deployment allocation recovery test fails (1 failed, 6 skipped); restored code passes.
- 118 cleanup/allocation tests across four suites and 84 provider tests passed before formatting. New cleanup controls cover malformed/conflicting404, ID/incarnation/clock races, in-flight create, unsettled crash, settled convergence, migration compatibility, failed settlement persistence, pending/failed receipts, and final async/sync ownership checks.
- Baseline root typecheck: 38/38 packages successful. Lint import sorting addressed; final full checks pending.
- Coordinator clarified the clear-ID live fixture was an agent suggestion, not a human authorization. No D1 mutation path exists. Live plan: normal one-small-GCP-node creation; read-only exact-name presence/absence with real provider code; normal delete and confirm at GCP. Lost response is covered by real SQL tests. No production resource mutation.

- Final specialist reviews: security, SQL/test, completion/constitution/docs PASS. 28 SQL cleanup cases and all 962 provider cases passed. Root lint23/23, typecheck38/38 and build19/19 pass. Root tests still running. Final late404 controls explicitly preserve adopted ID without termination proof.

- Final broad-suite follow-up: all previously failed four suites158/158pass; two additional real GCP fixture suites54/54pass after replacing bare404 with official structuredNOT_FOUND. New guarded teardown correctly rejects ambiguous404. Root rerun still in progress at10:37UTC. Preliminary staging46625125834 deployed and applied0271 but failed known runnerHealthCheck; workspacehealth200healthy. Finalhead deployment/livechecks and releasegates remain pending; track evidence in PR3038 and .do-state.md.

## Migration prefix collision after release resume (2026-12-08)

Main's inbox migration shares prefix 0271 with the node create-attempt migration.
Read-only D1 confirmed the node migration already applied on staging (ledger id 304,
2026-12-01 10:26:06 UTC) and staging2 (id 292, 12:17:39 UTC), before inbox delivery.
Preserve both exact filenames using the ordering checker's existing exact-set mechanism;
renaming would replay non-idempotent ALTER ADD COLUMN statements. Wrangler records and
compares complete filenames, not numeric prefixes. Added third-file/replacement refusal
controls; before fix 2 failed/8 passed, after fix 10/10 pass. Migration safety passes
(251 FK relationships, zero new violations). Incremental cloudflare-specialist review PASS.
