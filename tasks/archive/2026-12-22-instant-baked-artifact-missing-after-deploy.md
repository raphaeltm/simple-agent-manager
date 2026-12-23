# Instant container baked artifacts unreadable after staging deploys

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

- [x] Determine which image the failed container ran (rollout state and image digest at 01:46Z)
      and why it lacked the baked artifacts
- [x] If a launch can reach a not-yet-rolled-out or partial image, make the deploy wait cover it,
      or make the launch path retry `baked_artifact_missing` once instead of failing the task
- [x] Surface the container's bootstrap error reason in the task's error message, not only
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
- [x] Specialist reviews (Cloudflare/security/constitution/test/docs/UI) passed or findings addressed.
- [x] Final task-completion validation before archive (PASS).
- [x] Staging deploy, immediately launch <=5 Instant sessions total, including an injected failure;
      max concurrency three, clean resources and release the slot.
- [x] Real VM provisioning/heartbeat/access regression verification for deployment changes.
- [x] Archive this task after task-completion validation.

Merge and main CI monitoring remain tracked in the PR and `.do-state.md` after pre-merge archival.

### Trace and impact

Image build → bootstrap file checks → platform exit → Container SDK startup →
`VmAgentContainer.startConfiguredContainer` → `launchVmAgentContainer` →
`launchInstantSession` catch persists the message through `failSession` and
`finalizeWorkspaceLifecycleClosure`. Startup retry occurs before vm-agent workspace provisioning/prompting; the D1 workspace row
already exists.
The retry neither allocates another node/workspace nor retries an ambiguous provisioning operation.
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


### Completed staging evidence (PR #3198)

- Injected fixture job `f9ddc67f9e37abb3bae8a422d50d42df` completed 09:47:06.220Z,
  after rollout 1824 reached 100% at 09:46:09.007Z. One session accepted 19.8 seconds later;
  binaryExecutable=true/versionReadable=false twice, exactly one retry on the same deployment
  and placement. Its persisted task error names `baked_artifact_missing`.
- Normal image job `1705397ac55df4668024578f56cb047b` completed 10:06:19.676Z,
  after rollout 1825 reached 100% at 10:05:35.397Z. First normal session accepted 38 seconds later.
- Final integrated head `8376808de80928bf98eafe4a0382fd8c92b9fc32` (latest main merged cleanly):
  job `b3557a3030928d0b43b19e815c737342` completed 10:24:20.414Z, after rollout 1826 reached
  100% at 10:23:15.949Z. Three sequential sessions began 27,57 and84 seconds after completion.
  Each reached running/error=null and reported release `2e5201c52d0dce5cba8165573bd60898ce825c6e`.
  Published image `sha256:989055388af5237b33dfe434c15acb7d1f32c3d1464a37a21c6b6524f470a147`
  independently inspected: USER node, metadata root:root0644, binary0755.

| Trial | Accepted UTC | Task | Boot result before explicit teardown |
| --- | --- | --- | --- |
| 1 | 09:47:25.993 | `01MAEJC4APK0AC1ZWY7RGXM5YQ` | Expected named artifact failure after two attempts |
| 2 | 10:06:57.608 | `01MAEKFX70RF65VXB4S6YA3BR4` | Running; no error |
| 3 | 10:24:47.467 | `01MAEMGJW2HJFY3Y610BYSK08C` | Running; no error |
| 4 | 10:25:17.778 | `01MAEMHESTYQJF47WZCAM8G6ST` | Running; no error |
| 5 | 10:25:44.313 | `01MAEMJ8HGQG3KQ5A69T4EF43V` | Running; no error |

Exactly five Instant sessions total; concurrency one. All test workspaces were removed and container
nodes terminalized. Results above were sampled before explicit teardown, which terminalizes tasks.
The VM was strictly deleted after reconciling one transport timeout; all six test chats were archived.

Live injected failure card confirmed after the final deploy at 375×667 and1280×800, with no browser
page errors. Library [mobile evidence](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MAEMNE75VBYRBSYXKNDA57W1)
and [desktop evidence](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MAEMRSFBGZR13J0CQGGAK4VC).
The actual FailureCard/production-CSS local harness passed18 stress/keyboard/overflow cases at
375,1280 and320px; UI specialist rubric4/4/4/4/5. No component styles or handlers changed.

Fresh VM task `01MAEMMR5TGCRSVK4ZDCQG610W`, node `01MAEMMZP6TYCXDF14V8NNS9PK`:
provider create requested10:27:23.641Z, returned10:27:46.576Z, first heartbeat10:29:22.744Z
(119 seconds from request,96 from response). Two CPUs, expected agent release; system-info and
real terminal printf round trip at `https://ws-01MAEMTVZVWSRNHP0SZKK4V29T.sammy.party`
verified10:31:18Z. Strict node removal confirmed10:36:04Z; workspace absent and chats archived.
Standard smoke:12 passed/1 optional audit skipped. Full integrated checks:41 test tasks
(API19,371/web5,671),38 typecheck tasks,23 lint tasks,19 build tasks. Source contracts and agent
instruction budget checks passed. No production deployment was run.

Final task-completion/doc-sync validator: PASS for this task and the related rollout-wait task. Primary staging released10:39:57Z; next queued task notified. Merge and main-CI monitoring remain Phase7 obligations.
