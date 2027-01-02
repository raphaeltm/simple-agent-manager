# Reboot a disposable rented staging GCP node

This is a destructive development check, not a production reboot control. GCP reset abruptly
power-cycles the VM. It can discard memory and corrupt a filesystem. Use only a newly provisioned,
explicitly disposable SAM-managed test node in your staging lease. Never authorize an existing
user machine, another agent's workspace, an owner-added machine, or a shared node.

The provider interface is optional: `Provider.requestVMReboot(target, requestId)` returns an opaque
operation ticket; `getVMRebootStatus(ticket)` reads that operation. Missing capability means
unsupported. GCP performs one POST against the numeric instance ID after checking exact zone,
project and ownership labels. It never falls back to the mutable instance name or another account.
The numeric reset path must be exercised on the target installation; an unsupported numeric address
is a refusal, never permission to try a name. Start/stop behavior is unchanged.

## Prepare the isolated test

1. Reserve and deploy through the [staging service](../../scripts/deploy/staging-service.mjs),
   following rule 13. Keep your lease throughout verification and cleanup. Restore only settings
   you changed. Keep rented rootless Docker opt-in; this capability does not enable it.
2. Provision your own disposable GCP node and one workspace through SAM's existing APIs. The
   workspace must have a persisted `exclusiveNode: true` resource reservation, and be the only
   non-deleted workspace on that node. Save any intended test file before the reset. Bound your VM
   lifetime and select an offering that keeps the incremental trial under the authorized budget.
3. Read the exact node and workspace rows using the read-only staging D1 debugging path. Record
   `nodes.id`, `user_id`, `provider_instance_id` (numeric), `runtime_incarnation_id`, `vm_location`,
   and the workspace ID. Read `ENVIRONMENT` and `SAM_INSTALLATION_ID` from this installation's
   deployed Worker settings (plain-text bindings only). Record the GCP project ID from the pinned
   provisioning credential's non-secret configuration; the provider checks it independently.
   Do not decrypt or export any credential. The separate debugging GCP identity is read-only and
   cannot reset the VM; reset runs in the API Worker through `resolvePinnedNodeProvider`.
4. Create an untracked plan file under `.tmp/`, containing these exact values:

   ```json
   {
     "nodeId": "EXACT_NODE_ID",
     "userId": "EXACT_STAGING_OWNER_ID",
     "workspaceId": "EXACT_EXCLUSIVE_WORKSPACE_ID",
     "incarnation": "EXACT_RUNTIME_INCARNATION",
     "instanceId": "1234567890123456789",
     "providerScope": "EXACT_GCP_PROJECT_ID",
     "location": "us-central1-a",
     "installationId": "EXACT_32_HEX_INSTALLATION_ID",
     "environment": "staging",
     "expiresAt": 0,
     "deadlineSeconds": 300,
     "disposable": true
   }
   ```

   Set `expiresAt` to an explicit near-future Unix millisecond timestamp covering your run. Use the
   actual environment binding (`staging` or `staging2`), not the installation's friendly name.
   The signed-in account must be an active superadmin and the exact node/workspace owner.
   Use the VM-agent release from this change on the disposable node. The existing authenticated
   `/system-info` response must carry `hostUptimeSource: "proc-uptime-live-v1"`: the handler reads
   `/proc/uptime` directly after authorization while other system metrics may stay cached.
   Older agents are refused before the one-shot claim or reset; do not bypass the marker.

## Authorize and invoke

Authorize by writing this one non-secret plan to the selected installation's KV. This does not
reset anything. Run through `exec_with_secrets`, with `secretNames: ["CF_TOKEN"]`:

```sh
node scripts/e2e/disposable-node-reboot.mjs authorize staging2 --plan .tmp/reboot-plan.json --account EXACT_CF_ACCOUNT_ID --kv-namespace EXACT_STAGING2_KV_NAMESPACE_ID
```

Then run through `exec_with_secrets` with `secretNames: []` and
`oidc: { audience: "https://api.sammy2.party/api/auth/workload-identity-login" }`:

```sh
node scripts/e2e/disposable-node-reboot.mjs run staging2 --plan .tmp/reboot-plan.json
```

For `staging`, use its API audience and supply `--target` with an allowed staging workload sign-in
target. The staging2 target comes from `scripts/deploy/staging-services.json`. The caller holds
cookies only in memory and prints only bounded operation/recovery evidence. `--request-ms` and
`--poll-ms` tune transport/poll budgets; the plan's recovery deadline is 30–900 seconds.

The only mutating API request is
`POST /api/nodes/:id/disposable-reboot-test` with
`{ confirmInstanceId, confirmIncarnation, disposable: true }`. It requires the exact operator plan
at `disposable-node-reboot-test:<nodeId>` in KV. Production and unknown environments return 404.
A unique durable D1 claim is written **before** dispatch, fencing new placement even if the caller
or Worker dies. Duplicate starts return that record, never another reset. The authorized existing
workspace may restart on the same incarnation; new work cannot be placed there. The fence remains
until the node is deleted. Do not clear it to repeat a trial; create another disposable node only
if the cost budget and coordinator permit it.

## Interpret the evidence

- `dispatch: accepted` proves only that GCP returned an operation ticket.
- `provider.state: pending` means the provider has not completed it.
- `provider.state: failed` is a provider failure, never SAM recovery.
- `dispatch: unknown` means acceptance is unproven, including refusal or a lost response. The
  fixed `dispatchError` explains whether IAM/provider refusal was observed. Do not resend.
- `recovery: recovered` additionally requires a host uptime sample proving a boot after this exact
  reset operation's validated `startTime` (`provider.startedAt` in the output), a heartbeat after
  that boot that is still current, and unchanged node/provider incarnation. `requestedAt` records
  the durable claim time, before provider lookup and dispatch; it is not the reset's start time.
  Restarting just the agent cannot satisfy this check. Provider completion alone cannot pass.
  The versioned live-uptime marker is mandatory both before dispatch and during inspection;
  HTTP `no-store` alone does not make an agent's internally cached metrics fresh.
  The inferred boot lower bound subtracts one centisecond for procfs uptime precision.
- `recovery: timed_out`, malformed/missing evidence, unreachable diagnostics and identity changes
  do not prove recovery. Read-only inspection may be repeated; reset may not.

After any interrupted caller, inspect with a fresh API-audience token:

```sh
node scripts/e2e/disposable-node-reboot.mjs status staging2 --plan .tmp/reboot-plan.json
```

This calls `GET /api/nodes/:id/disposable-reboot-test`, which never sends a reset. A timed-out
test remains timed out even if a late provider operation succeeds.

The parent still owns the [combined default-on check](../../tasks/backlog/2026-12-29-rootless-docker-default-on-preconditions.md):
Docker user daemon, root daemon stopped/disabled, metadata block, Docker mode report, existing
workspace and uncommitted file, then a responding chat. The reboot caller does not certify these.
Save sanitized results and annotated MP4 proof in the Library. Remove only your workspace/node
through normal SAM deletion, verify provider deletion, delete only your KV authorization key,
restore your changed settings, and release your staging lease.

## IAM and provider semantics

Use the existing pinned provisioning identity. No new role, broad grant or WIF binding is added.
The relevant permissions are `compute.instances.get`, `compute.instances.reset` and
`compute.zoneOperations.get`. Missing permission fails the test. See Google's
[hard reset API and permission](https://docs.cloud.google.com/compute/docs/reference/rest/v1/instances/reset),
[reset risks](https://docs.cloud.google.com/compute/docs/instances/reset-instance), and
[operation reads](https://docs.cloud.google.com/compute/docs/reference/rest/v1/zoneOperations/get).

Implementation: `disposable-node-reboot.ts` owns target/credential/evidence checks;
`disposable-node-reboot-store.ts:claimRebootTest` owns the atomic one-shot claim;
`provisioned-node-ownership.ts:buildProvisionedNodeHoldSqlPredicate` fences selection and final
admission; `gcp-reboot.ts` owns immutable provider dispatch and operation validation. The
[bounded model](../architecture/DisposableReboot.tla) checks selected interleavings, not the code.
