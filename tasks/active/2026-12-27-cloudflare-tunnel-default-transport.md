# Make Cloudflare Tunnel the default VM transport

## Problem

Raphaël, 2026-12-27: "Tunnels should really be the default." Today an unset `VM_AGENT_TRANSPORT`
means direct mode (`vm-public-dns`): a public agent port, a per-node A record and an Origin CA
certificate. Both staging installations have run tunnels since November and production was
switched by hand on 2026-12-27. The default must flip so an installation that sets nothing gets
tunnels, without taking VM creation away from installations whose Cloudflare token lacks the
tunnel permission (rule 71). Removing direct mode is out of scope; a deprecation notice is in.

Idea: 01MAVXYG3MTSK6VCRFJQSZ3EED (step "Flip the default" and the deprecation notice).

## Research findings

- `resolveManagedNodeTransport` (`apps/api/src/services/node-tunnel-config.ts`) is the only
  resolver; callers are `provisionNode` (`node-provisioning.ts`) and
  `durableAttemptTunnelBudgetMs`. Unset and `vm-public-dns` return `null` (direct). Instant and
  user-owned machines return `null` from the cloudflare-tunnel branch; own machines get a tunnel
  elsewhere. `reverse-tunnel` is handled by `nodeTransportExtension` before that branch.
- `OMITTED_WORKER_VAR_DEFAULTS.VM_AGENT_TRANSPORT = 'vm-public-dns'`
  (`scripts/deploy/worker-var-defaults.ts`); probe in
  `apps/api/tests/unit/config/omitted-worker-var-read-paths.ts`. Installer-run installations drop
  a deployed var equal to the source default (`carryDeployedVars`), so after this change an
  installation that set `cloudflare-tunnel` explicitly loses the binding and follows the default.
- Tunnel mode needs the Worker's `CF_API_TOKEN` to hold Account → Cloudflare One Connector:
  cloudflared → Edit. Installer-created runtime tokens include it
  (`apps/installer/src/credentials.ts`); fork deployments and older tokens may not.
- Cloudflare docs: `GET /accounts/{id}/cfd_tunnel/{id}/token` accepts only Write permissions
  (`Cloudflare One Connector: cloudflared Write` and equivalents). Verified 2026-12-27 with the
  limited staging debugging token (no tunnel permission): HTTP 401, code 10000.
- Deploy-time checking was rejected: the deploy token is not always the Worker's token, the owner
  can change permissions after a deploy, and a pinned `vm-public-dns` binding would be carried
  forever by `carryDeployedVars` even after the permission is added.
- `scripts/selfhost/celld-config.ts` sets `reverse-tunnel` explicitly: unaffected.
- Cloudflare limits: 1,000 `cloudflared` tunnels per account included; Tunnels for Platforms adds
  more at $4.50 per tunnel per month (cloudflare-one/account-limits, tunnel/features/tunnels-for-platforms).
  SAM deletes a node's tunnel when the node is removed (`node-tunnel-cleanup.ts`).

## Design

- Unset now resolves to the tunnel intent for managed VMs.
- When the transport came from the default, `provisionNode` probes the Worker's own token before
  choosing: granted (a 404 with a Cloudflare error code other than 7003, for a reserved
  nonexistent tunnel id) → tunnel; refused (a 401/403 with a Cloudflare error code) → direct mode
  for this node, recorded as a warn log and a `platform_errors` warning that names the permission,
  but only while this installation has never run a managed VM on a tunnel. Condition: "this
  installation never relied on tunnels". Signal: no `nodes` row (any status, deleted included) with
  `transport='cloudflare-tunnel'`, `node_class='managed'`, `runtime='vm'` (`hasRunManagedVmTunnels`),
  read only inside the refused branch. Once such a row exists, or the lookup fails, a refusal fails
  the attempt with an error naming the permission and the `vm-public-dns` opt-out. Divergence: an
  installation that tried tunnels and then deliberately went back by deleting the binding now fails
  loudly instead of falling back (it must set `vm-public-dns`); own machines always run tunnels and
  are excluded so they cannot remove the fallback for managed VMs.
  Anything else (including a 7003 routing 404 or a 401/403/404 without Cloudflare's error
  envelope) → the attempt fails, nothing cached, no downgrade. That failure is permanent for the
  task today; retrying it is deferred to
  `tasks/backlog/2026-12-27-transient-tunnel-api-errors-fail-tasks.md`.
- With the recorded default at `cloudflare-tunnel`, the installer drops a deployed explicit
  `cloudflare-tunnel` binding on its next update. Such an installation has run tunnel VMs, so the
  history gate keeps it fail-closed on a refusal, which is what its explicit setting meant
  (coordinator design change, 2026-12-27).
- An explicit `cloudflare-tunnel` never falls back. A 401/403 from the tunnel API names the
  permission in its error.

## Implementation checklist

- [x] `resolveManagedNodeTransport`: unset → tunnel intent; add `isDefaultManagedNodeTransport`
- [x] `probeTunnelWritePermission` in `cloudflare-tunnel-api.ts`; permission hint on 401/403 errors
- [x] `resolveNewManagedNodeTransport` (new module) used by `provisionNode`
- [x] Recorded default updated to `cloudflare-tunnel` (the existing read-path probe resolves the
      absent var through the real resolver and needed no change)
- [x] Fake Cloudflare: probe path
- [x] Tests: resolver with nothing set (workspace, deployment, Instant, own machine, explicit
      vm-public-dns, reverse-tunnel, typo); probe classification incl. degraded; provisionNode
      with nothing set for granted / refused / degraded; explicit tunnel + refused fails naming
      the permission
- [x] Update existing tests that assumed unset = direct
- [x] Docs: configuration.md, self-hosting.mdx, installer.mdx, security.md, `.env.example`,
      `env.ts` comment, recent-product-changes; deprecation notice for direct mode
- [x] Guard-deletion checks recorded for the PR
- [x] Refused branch gated on tunnel history (`hasRunManagedVmTunnels`), read only on a refusal

## Acceptance criteria

- [ ] With nothing set, a new managed VM (workspace or deployment) gets a tunnel when the token can
      create one (test + staging)
- [x] With nothing set and a token lacking the permission, VMs are still created in direct mode
      and the owner sees a warning naming the permission, while the installation has never run a
      tunnel VM (test)
- [x] After a managed tunnel VM has existed (running or deleted), or when that history cannot be
      read, a refusal creates nothing and fails naming the permission and the opt-out (test)
- [x] A degraded probe never downgrades and never counts as permission (test)
- [x] Explicit `vm-public-dns` keeps direct mode; `reverse-tunnel` unchanged; unknown value fails closed
- [ ] Deployed staging API Worker has no `VM_AGENT_TRANSPORT` binding and a new VM comes up on a tunnel
- [x] Docs describe tunnels as default, the permission as required, the opt-out and the deprecation

## Notes

- PR #3318. Guard-deletion evidence and override listing are in the PR body.
- Staging GitHub Environment still holds `VM_AGENT_TRANSPORT=cloudflare-tunnel` (2026-11-17); it
  equals the default and staging deploys through its installation service, so it is inert.
- The limited staging `CF_TOKEN` cannot read Worker settings (401), so the deployed-binding check
  needs another read path during the staging turn.

## References

- Rules 07, 62, 70, 71, 74, 76
