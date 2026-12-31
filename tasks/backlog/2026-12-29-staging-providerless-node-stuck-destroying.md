# Staging Providerless Node Stuck in `destroying` Since 2026-12-26

## Problem

Staging node `01MAT1H5KJZPBKJT97H7YEKF3Z` has been in `destroying` since 2026-12-26 20:55 UTC. It
never received a provider instance (no server ID was recorded) and never sent a heartbeat. Every
cleanup sweep refuses it with `teardown_credential_generation_changed`, then backs off.

This is the case `services/node-operator-deletion.ts` describes: a providerless node whose pinned
platform credential was re-saved after the create, so only the old credential generation could have
proved that no server exists, and strict teardown refuses forever. The designed way out is a
superadmin's attestation (`findNodeServerAtProvider`, then the attested proof). An agent did not run
that step: on success it deletes the node, and the attestation is an operator's decision.

Whether a server exists at the provider is unproven. The only lookup available is the attestation's
own provider check.

## Context

Found on 2026-12-29 while cleaning up after live staging verification of #3340 and #3354
(`tasks/archive/2026-12-28-own-signin-local-route.md`). The node predates that
work and is not one of its test nodes.

## Acceptance Criteria

- [ ] A staging superadmin runs the operator node deletion for this node. The attestation's provider
      check either finds no server, and the node is removed with an attested proof, or finds one,
      and that server is deleted through the normal path.
- [ ] Confirm the `node_destroying_too_long` anomaly listed this node while it was stuck. If it did
      not, file a follow-up for the anomaly's coverage of providerless nodes.
- [ ] Staging shows no node left in `destroying` with this reason code.
