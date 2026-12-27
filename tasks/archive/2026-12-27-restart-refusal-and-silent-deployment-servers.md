# Refuse an agent restart that would silence a server; surface silent deployment servers

Task 01MAVMT6SHJQDNRJ1FQH7J7XX2 (parent 01MAT689Y04HJPDHQ1PPS3RB9H, token-flow review items 6 and 7).
Branch `sam/control-plane-refuse-agent-7j7xx2`.

## Problem

**Item 6.** `restart_vm_agent` (Operations action, `operations-actions/executors.ts:restartVmAgent`)
restarts the VM agent with no check of the node callback credential the new process will load. The
agent reads `/etc/sam/callback-token` at startup (`config_load.go:loadCallbackToken`). Agents built
before #3305 never rewrite that file, so on a server older than the credential lifetime (24 h) a
restart loads the expired first-boot credential, every callback gets 401, and the server goes
silent. #3305 agents persist renewals and repairs before adopting them, but nothing proves at
restart time that the saved file is one the control plane will accept for long enough.

**Item 7.** A deployment server that stops heartbeating is recorded nowhere anyone looks without
asking. `sweepUnhealthyNodes` handles workspace nodes only. The `stale_node_heartbeat` anomaly
appears only when someone runs `ops_find_anomalies`. Nothing reaches the incident queue or the
deployment owner. The deployment page reads the stored `nodes.health_status`, which for a
deployment server changes only when someone opens its node page (`refreshNodeHealth`) or it
heartbeats again, so a silent server can show as healthy there.

## Research findings

- Condition (item 6): after restart, the agent loads the saved file; the control plane accepts it
  iff `verifyCallbackToken` passes: signature (current or previous key), `type=callback`,
  `scope=node`, `workspace=nodeId`, `iat`, not expired, and `cgen` equal to
  `nodes.callback_generation` (`assertCallbackCredentialGenerationCurrent`; NULL for VM rows, so a
  token without `cgen`).
- Signal options: `/system-info` `callbackCredential.persistedIssuedAt == issuedAt` (#3305). The
  peer task 01MATWMXY413WCWRB0WTF8CJJM confirmed this is a timestamp hint, not proof (second
  precision, no signature/expiry/generation check of the file), and a control-plane pre-read races
  with renewal. Rule 74: key on the condition. Chosen signal: the agent validates the saved file
  itself under `nodeCallbackMu` (the lock renewal and repair hold) with
  `jwtValidator.ValidateNodeCallbackToken` (signature via the control plane's JWKS, type, scope,
  identity, expiry), compares its `cgen` with the generation the control plane sends, and checks
  remaining lifetime against a margin. It claims the restart inside the same lock.
- Divergence (rule 74): the chosen signal can refuse a restart that would have been fine. A server
  whose agent build does not advertise the check is refused even when it is under a day old. That
  is a chosen cost; restarts are rare operator actions, and the next step is named.
- Renewal timing: `shouldRefreshCallbackToken` renews at half lifetime (12 h of 24 h) on heartbeat,
  so a healthy server's saved credential always has more than ~12 h left. A margin of 1 h is
  reached only after ~11 h of failed renewals.
- Check-then-act: decision and claim happen under one lock. Afterwards renewal and repair persist
  before they adopt, so the saved file only moves to a newer valid credential; a failed persist
  leaves the checked file in place.
- Callers of `/admin/restart-agent`: only `restartVmAgent` (grep, web and API).
- Item 7 `health_status` readers (decision: the sweep does NOT write `health_status`):
  `deployment-node-admission.ts`, `deployment-legacy-node-admission.ts` (placement),
  `routes/nodes.ts`, `routes/workspaces/_helpers.ts`, `workspace-create.ts`,
  `vm-prompt-delivery-target.ts`, `task-runner/node-selection.ts`, `operations-node-liveness.ts`,
  `deployment-environment-summary.ts` (display). Writing it on a schedule would change placement
  answers, so the sweep records `node_health_events` only and the deployment summary derives health
  live for display.
- `node_health_events` (unique on node, episode, event, reason) is an episode ledger that needs no
  migration. Episode key: `last_heartbeat_at`, or `created_at` when the server never reported.
- Owner surface: system error inbox items (`fileSystemError`, dedupe `error:<source>:<subjectId>`,
  `resolveSystemError`). The new source `server` has no fixes. Its link is an absolute app URL to
  the deployment page (`url` link kind, which the inbox already renders).

## Implementation checklist

### Item 6

- [x] vm-agent: `/admin/restart-agent` requires a JSON precondition (400 without it)
      `{savedCallbackCredential:{minValidSeconds, callbackGeneration}}`. Under `nodeCallbackMu`,
      check the saved file (regular, bounded read, validates, generation equal, lifetime ≥ margin),
      then claim the restart. Refuse with 409 and a reason code; a 400 for a malformed body.
- [x] vm-agent: `/system-info` advertises `callbackCredential.restartCheck: true`.
- [x] Go tests: every refusal reason, the allowed control, the midpoint tests (renewal and repair
      after the claim), a missing or malformed body (400), standalone mode, the lock test.
- [x] API: `restartVmAgent` reads system-info and refuses when the capability is absent, the
      server is unreachable, or the answer is malformed. Otherwise it sends the precondition with
      `nodes.callback_generation`, and maps each 409 reason to a plain refusal with a next step.
- [x] Setting `operations.restartCredentialMinValidMinutes` (default 60, 5..720) in the typed admin
      registry.
- [x] API tests on a real SQL engine through `executeAction`: each refusal is recorded like other
      outcomes, the allowed control, the generation comes from the row, and no override exists.

### Item 7

- [x] Move `deriveNodeHealth` to a shared package; the deployment environment summary derives
      health live (display only).
- [x] New isolated cron step `deployment_server_silence`: candidates are running deployment-role
      nodes, ordered longest silent first, capped, with leftovers disclosed. Record a `silent` event
      per episode with reason `never_reported` or `stopped_reporting`.
- [x] Raise once per episode after sustained silence (a setting well above the stale bound, plus
      evidence from an earlier sweep), with a flap limit: a `persistError` warning with a stable
      message, plus an owner inbox item per environment on the server.
- [x] Close the inbox items when the server reports again, or is gone, or the environment moved.
- [x] Settings: sustained-silence minutes, flap-limit hours, scan cap, raise cap.
- [x] Anomaly and liveness text: distinguish never reported from stopped reporting; deployment
      servers are never drained or released for a missed heartbeat.
- [x] Tests: two-sweep idempotence, a short blip raises nothing, a sustained silence raises once,
      close on resume, the flap limit, the cap with disclosure, never vs stopped, the node and app
      untouched, isolation.
- [x] Read-only staging query: how many servers would qualify today. Result 2026-12-27 12:14 UTC:
      staging has 0 running deployment servers, so 0 qualify.

### Docs

- [x] Operations docs (restart refusal, silent deployment servers), admin settings guide,
      vm-agent reference for the new precondition.

## Acceptance criteria

- [ ] An allowed restart still works on a fresh server (staging, live).
- [ ] A restart is refused, with the designed message and an approval/audit record, on a server
      that cannot prove its saved credential (staging, live; nearest reachable case stated if the
      exact unsafe state cannot be produced).
- [ ] A deployment server that stops reporting shows up in anomalies, incidents, the node page, and
      the owner's inbox, and its app is untouched (staging, live).
- [x] Coordinator conditions met: generation compared with the control plane's; per-case next steps
      and no override; midpoint test; margin in the registry with stated frequency; the
      `health_status` reader audit; sustained silence ≥2 sweeps, once per episode, close on resume,
      flap-limited; tick cap with disclosure; one incident per episode; plain owner text; the
      round-trip budget stated.

## Review and validation notes (2026-12-27)

- Local reviewers (task-completion-validator, go-specialist, cloudflare-specialist,
  security-auditor) all ADDRESSED in 2567487a3 and b9898111e. The go reviewer's existing
  `auth/jwt.go` refresh-context issue is filed as
  `tasks/backlog/2026-12-27-vm-agent-jwks-refresh-context.md`.
- Owner decision relayed by the coordinator (inbox ask:01MAVNY624PWARNM05028XQVGX): merge on the
  closest staging proof. The credential-state refusals and a server going silent are proven by
  tests; the allowed restart, the older-build refusal and the silence scan are shown live.
- Full Go server suite: only two snapshot tests fail, because they read the agent workspace's
  `CODEX_HOME`; both pass with it unset. They are unrelated to this change.
- Codex review (PR #3313, P2): a failed owner filing or warning was lost for the whole episode,
  because the `raised` claim removed the episode from the scan. Fixed: the parts that land are
  recorded (`owners_told`, `warned`), and a bounded retry pass repeats only the missing parts for a
  server still silent in the same episode (`operations.deploymentSilenceDeliveryRetries`, default 3,
  spaced by the silence wait, sharing the raise cap). `persistError` now returns whether it wrote.
