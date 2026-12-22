# Instant container reported `baked_artifact_missing` once, shortly after a staging deploy

## Problem

An Instant (cf-container) session launched about three minutes after a staging deploy finished
failed at boot: the container logged
`{"event":"vm_agent_container_bootstrap_error","reason":"baked_artifact_missing"}` and the task
ended with "Container exited with unexpected exit code: 1". The bootstrap
(`apps/api/container-entrypoints/vm-agent-bootstrap.sh`) emits that reason only when
`/usr/local/bin/vm-agent` is not executable or `/etc/sam/vm-agent-version.json` is unreadable,
both of which the image bakes in (`apps/api/Dockerfile.vm-agent-container`).

A second Instant launch 20 minutes later booted normally
(`vm_agent_container_bootstrap_ready`, artifact release `918f3b49…`). The original report assumed the same deployed image. Investigation below proves different
deployments and shows why equal agent versions do not establish equal images.

## Context

Found 2026-12-22 during staging verification of PR #3188. Staging (sammy.party) deploy of commit
`32882e56` completed 01:43:27Z (service job `cd92f79dd0f76aafb12d77e89a1b91b8`). Failed launch:
task `01MADPVVC89461VMCWA3HNJNE6`, workspace `01MADPVVYT3D3KBA3B9T98SV8S`, container
`01madpvvrfs7q2yqck12pcjep6`, bootstrap error at 01:46:45Z (container application
`a036915c-4782-424b-aab5-f7da986ef83f`, colo EWR). Successful relaunch: 02:07:25Z. The deploy is
documented to wait for container rollouts (`scripts/deploy/wait-container-rollout.ts`).

## Acceptance Criteria

- [ ] Determine which image the failed container ran (rollout state and image digest at 01:46Z)
      and why it lacked the baked artifacts
- [ ] If a launch can reach a not-yet-rolled-out or partial image, make the deploy wait cover it,
      or make the launch path retry `baked_artifact_missing` once instead of failing the task
- [ ] Surface the container's bootstrap error reason in the task's error message, not only
      "Container exited with unexpected exit code: 1"

## Investigation and implementation (2026-12-22)

Root cause: a freshly compiled version manifest inherits the installation builder's `umask 077`
(`scripts/deploy/installer-builder-bootstrap.sh`, `packages/vm-agent/Makefile:prepare-container`).
Docker COPY retains root ownership and mode 0600, while the final image uses `USER node`.
The binary is executable; the manifest is unreadable. Cache restoration normalizes output modes
(`scripts/deploy/installer-build-cache.mjs:restore`), so rebuilding from cache can produce a
working image with the same agent release and binary digest. A completed rollout cannot fix an
unreadable file already baked into its target image.

Evidence collected read-only from Cloudflare API and OCI manifests/config/layer tar headers:

- Staging2: actual deployment `d03e63f5-285e-4908-8d5d-d7bc67919891`, version 122, image
  `sha256:679237239ef9aafa02daade8d192f404cf241265cefd880653c47832b7bf8ba2` (deployment GET confirms
  the mapping). Manifest is root:root 0600, binary 0755, image user node. Both 09:02:18.079Z and
  09:09:31.319Z failures used that deployment (ATL), after rollout completion 08:55:43.192Z.
- Primary: rollout 1819 started 01:42:43.049Z, completed 01:48:44.799Z; installation service
  completed 01:43:27Z and failure occurred 01:46:45.968Z. Previous image
  `sha256:e3a5305bcf15320b443d455247fd5af17ed395872b77018b5c18f5106c19834a` has root:root 0600
  metadata; replacement `sha256:058df0cb224ebb5b1d341a4698f420ac2beba2801c42c9946d4c6c0d81cc51c9`
  has 0644. Both binaries are 0755 with the same agent release.
- The failed primary deployment is `d037e58d-4712-43d7-a208-5c90ae8e7a29`; the 02:07:25.186Z
  successful boot used a DIFFERENT deployment, `d03bf08a-2f2c-4a68-a3b7-424df43a6d77`. Historical
  deployment GETs now return 404, so the exact historical primary image mapping remains inferred
  from the rollout boundary and permissions, not recoverable directly. Current instance image
  fields have been rewritten by subsequent rollouts and cannot establish historical identity.
- Installation service calls `deployEngineApi` and did not invoke the rollout gate at all.
  The existing 2026-12-14 backlog task identifies the same missing wiring.

### Checklist

- [x] Make metadata readability independent of compile/cache path with Docker COPY --chmod=0644.
- [x] Reserve bootstrap exit 78 and report which file check failed without printing paths or secrets.
- [x] Classify only the exact SDK exit contract, retry once after positive physical termination,
      within the existing lifecycle lock on the same container and launch identity.
- [x] Preserve a named bootstrap reason through the launch error used by task failure persistence.
- [x] Wire shared snapshot/wait gate around installation-engine API publication, including clean creation.
- [x] Regression tests first: original code failed 5/12 bootstrap tests and 3/3 deploy-gate tests.
- [x] Installed SDK slice executes actual bootstrap shell and verifies [78,0] and [78,78] outcomes.
- [ ] Specialist reviews and task-completion validation.
- [ ] Staging deploy, immediately launch <=5 Instant sessions total, including an injected failure;
      max concurrency three, clean resources and release the slot.
- [ ] Real VM provisioning/heartbeat/access regression verification for deployment changes.
- [ ] Archive this task, merge after gates, monitor main CI.

### Trace and impact

Image build → bootstrap file checks → platform exit → Container SDK startup →
`VmAgentContainer.startConfiguredContainer` → `launchVmAgentContainer` →
`launchInstantSession` catch persists the message through `failSession` and
`finalizeWorkspaceLifecycleClosure`. Startup retry occurs before vm-agent workspace provisioning/prompting; the D1 workspace row
already exists.
it neither allocates another node/workspace nor retries an ambiguous provisioning operation.
Launch, wake and SDK implicit starts share the guarded startup; VM provisioning is unchanged.
Installer publication now pays bounded rollout reads (default every 10 seconds, maximum 20 minutes)
per API publication; no request-path database reads or infrastructure are added.

### Staging injection plan

Use an isolated temporary fixture branch with `ENV VM_AGENT_VERSION_FILE=/missing` in the image,
deployed through the reserved installation service. One Instant task must fail after exactly two
bootstrap attempts with the named error. Redeploy the final candidate and immediately launch
up to four sequential normal Instant sessions. This exercises the real task error path without
shipping a test-only API or production fault-injection setting.

### Release verification

Merging does not deploy production. After the owner approves the next release through the
production installation service, start an Instant chat soon after the update completes and
confirm it reaches a ready agent. Check bootstrap readiness and absence of named artifact errors.
Never run Deploy Production.
