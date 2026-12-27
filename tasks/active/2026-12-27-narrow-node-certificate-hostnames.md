# Narrow per-node Origin CA certificate hostnames

SAM task `01MAVETJ6G028DPZGDJDFQ7R55` (split from PR #3308, implemented by task `01MAV2E6ANCXZQVJ17CKXMRWG6`).

## Problem

Per-node Origin CA certificates for direct-transport (`vm-public-dns`) nodes name the installation's
wildcards (`*.BASE_DOMAIN`, `*.vm.BASE_DOMAIN`, `BASE_DOMAIN`). The Worker reaches a node only at
`{nodeId}.vm.BASE_DOMAIN`, so the certificate should name only that hostname.

## Research findings

- The Worker builds every node URL from `getNodeBackendHostname` (`apps/api/src/services/dns-core.ts`);
  browser `ws-*` hostnames reach the node only as `X-Forwarded-Host`.
- App routes on deployment nodes use Caddy with their own ACME certificates.
- Tunnel, reverse-tunnel, own-machine and Instant nodes get no Origin CA certificate
  (`routes/node-lifecycle.ts` refuses them).
- A node keeps the certificate from its first boot; nodes created earlier keep broader names until replaced.
- Neither staging installation creates direct-transport nodes: both Workers run
  `VM_AGENT_TRANSPORT=cloudflare-tunnel`, and every VM node since 2026-11-11 (staging) and 2026-11-16
  (staging2) is tunnel transport. Production runs the code default, `vm-public-dns`.

## Implementation checklist

- [x] `buildOriginCaHostnames(nodeId, baseDomain)` returns only the node's backend hostname
- [x] `issueNodeOriginCertificate(env, nodeId, csr)`; route passes the verified node id
- [x] Docs: `apps/www/src/content/docs/docs/architecture/security.md`
- [ ] Live proof on an installation that creates a direct-transport node: fresh VM, browser workspace,
      forwarded port and a WebSocket through it, then delete the node

## Acceptance criteria

- [x] The certificate request names exactly the node backend hostname (`tests/unit/services/origin-ca-certificates.test.ts`)
- [ ] Verified live on a direct-transport node (blocked: no staging installation creates one)
