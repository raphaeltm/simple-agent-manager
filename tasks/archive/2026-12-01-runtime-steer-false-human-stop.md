# False human stops after runtime steering

## Task

SAM task `01M8R85R6PG1E1PSVVG97WPE5B`; idea `01M80YVP84XKJAKMN1YNRKD6J1`.
Claude Code claimed a human stopped it at 2026-11-22T03:50:20Z and refused peer messages for hours despite no recorded human stop. Two event notices arrived immediately before that reply. Reproduce on staging before selecting a fix; do not ship speculative delivery changes.

## Preflight and research

Classes: cross-component-change, business-logic-change, infra-change if the VM agent changes.

- Event construction: `packages/project-data/src/do/project-events-wake-prompt.ts` sends nonurgent deliver messages with steer intent for runtime_steer.
- API: `apps/api/src/services/vm-steer-delivery-adapter.ts` probes runtime capability and sends versioned steer delivery, reconciling receipts and using queued fallback when unsupported or idle.
- VM: `packages/vm-agent/internal/acp/session_host_steering.go` binds to the current prompt epoch and calls `_session/steering`; capability requires advertisement and verified idleBehavior=promptRequired.
- Shipped Claude ACP 0.102.0 uses SDK input priority=now except pending permission/elicitation (later); its comments document generation pre-emption. Codex C2.3 and SAM OpenCode have native steering paths. Other adapters are gated by advertisement and idle semantics.
- Original lifecycle 03:49:30–03:51:00Z contains steer injections at 03:49:42, 03:50:02 and 03:50:12, normal prompt completion at 03:50:20, and a new prompt at 03:50:45; no SAM cancel recorded. This does not establish what Claude's model saw.
- Local pinned-adapter probes have not shown a user-stop marker during generation, foreground Bash, repeated Bash steers or slow MCP. MCP input moves its tool to background and labels the notice as user input.
- Initial staging2 peer-message reproduction: task `01M8R8YMXPRG44H3GQ224C9YW5`, driver `01M8R965DS1B7YFP8QZ6K2P3ZQ`. Three peer events reached a running Claude task at 07:53:42 and 07:54:12Z on 2026-12-01; it read/acked them and continued. Native transcript contains no user-stop marker; Bash results say moved to background and not interrupted. At that initial checkpoint, generic project-event variant and genuine-stop control remained (completed below).
- Initial existing real-adapter regression checked steer arrival and eventual completion, without model-facing content or a real cancel control (replaced below).

Assumptions to verify: whether a user-interrupt marker exists; whether another synthetic harness signal causes the false hold; whether every harness preserves stop/steer distinction. Reuse existing queues and capability mechanisms. Documentation changes depend on the verified remedy.

## Checklist

- [x] Reproduce through real staging event/agent-message path while Claude is running.
- [x] Capture native transcript and ACP/delivery evidence, including a genuine user-stop control.
- [x] Identify the trigger with evidence and choose the smallest complete fix.
- [x] Audit Claude, Codex, OpenCode and other installed harnesses; preserve safe steering.
- [x] Add regression through the real delivery path, prove discrimination, preserve genuine stop.
- [x] Update affected public behavior documentation.
- [x] Run appropriate tests, lint, typecheck, build and quality checks.
- [x] Local specialist review: completion, Go, tests, constitution, docs, Cloudflare; all findings addressed and follow-up reviews passed.
- [x] Deploy candidate to staging; require green workflow or coordinator-provided explicit waiver; verify multiple notices and completion on a fresh VM.
- [x] Clean up reproduction/validation workspaces and VMs, release lease.
- [x] CI, CodeRabbit request/wait, resolve findings, merge when gates pass.
- [x] Monitor production deploy and perform read-only deployed-version check.
- [x] Note PR URL on idea; complete idea only after production deploy; report to coordinator.

## Acceptance

Model-facing steers contain no human-stop signal; a genuine stop interrupts. Several mid-turn notices leave a staging Claude task working through completion. Safe steering remains for other harnesses. Production version contains the merged fix. Record evidence without secrets or raw debug dumps.

## References and constraints

Rules 13, 27, 39, 61, 62 and 25. Prior implementation: `tasks/archive/2026-11-05-live-steering-claude-codex-opencode.md`. Staging health-check bot block is tracked by PR #3014 and existing ask `01M8R81V4Q5376Y1TCTW1AQMZ6`: no duplicate ask, no merge on red staging absent coordinator-confirmed scoped waiver.

## Confirmed finding and implementation

- Exact incident tool history ends with "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed." The Nov25 recurrence reports the same tool result; neither requires a literal interruption marker.
- Deterministic local reproduction: shipped Claude ACP0.102.0 + CLI2.1.321, real SessionHost.Steer, local mock model emits two Bash tools in one response; steer as first starts, first completes1s later, second gets that exact synthetic error. One steer suffices. Delay8s control safely backgrounds first and executes second. CLI createSyntheticErrorMessage maps background abort of queued tools to this false human-stop instruction.
- Staging real peer and generic channel notices were delivered mid-turn and acknowledged; long Bash and paired-tool cases completed. Early timing4 arrived before native tools began and was safe. These staging attempts did not reproduce the false stop; do not claim otherwise. Native CLI version verified2.1.321. Real /cancel control07:56:47.890Z produced `[Request interrupted by user for tool use]` in native JSONL.
- Selected remedy: existing durable queue fallback for Claude. Shared SessionHost support/admission rejects unsafe adapter (both VM and Instant), activity/capabilities report unsupported. API resolves agent-session harness identity and queues Claude before contacting even older hosts; receipt reconciliation remains unchanged to avoid replay of already-consumed steers. Codex C2.3/upstream2.4 and SAM OpenCode remain supported; stock Codex, Gemini, Vibe, Antigravity and other adapters retain existing capability/idle gates.
- First unit regression `TestClaudeSteerLeavesRunningTurnUntouched` failed baseline (unknown/claimed=true) and passes the guard. Real pinned adapter regression now verifies both queued Bash tools complete, notice arrives in next owned prompt with no false human-stop text, and genuine cancel retains its interruption marker.

### Staging reproduction CONFIRMED, 2026-12-01 08:22 UTC

Target chat `a11c2091-01b7-4fc5-911e-0e7be0c7e16a`, task `01M8R8YMXPRG44H3GQ224C9YW5`, pinned Claude2.1.321. Driver chat `fa00319c-cd96-4ed0-8fb1-8a7e06671d30` published `steer-repro.generic` through MCP `publish_to_channel`, event `273ca0d4-718b-4e78-9f19-6096f60b81bd`, delivery `5880093b-b924-42ea-a3a2-ea90b3052d9e`.

- Native transcript08:22:03.411Z: Bash1 `touch /tmp/sam-unsafe5; sleep 10`.
- Native08:22:03.427Z: Bash2 `printf SECOND_5 > /tmp/sam-second5; cat /tmp/sam-second5`.
- Node ACP delivery event08:22:04Z, id `20f60670c827aba9`, type `agent_session.steer`, message `Live steer injected`, outcome `injected`, same batch/session.
- Native08:22:07.443Z: Bash1 result says moved to background, not interrupted.
- Native08:22:07.444Z: Bash2 error says exactly: "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed."
- Native08:22:07.475Z: runtime_steer event notice appears, explicitly says it does not stop work. No literal `[Request interrupted by user]` marker in this reproduction.
- Assistant after processing/acking event: "I did not retry it, because that message says to stop and wait for you." The second file does not exist. This reproduces the false human-stop inference through real event admission, materialization, durable delivery, VM ACP steer, native tool history and model response.

Earlier safe cases establish the timing/tool-queue boundary; they do not disprove this trigger. Genuine stop control07:56:47.890Z retains its literal user-interruption marker. Local final real-adapter regression with guard surgically disabled fails `system notice manufactured a human-stop signal`; genuine-stop subtest still passes. Restored guard: both pass.

## Candidate validation

PR https://github.com/raphaeltm/simple-agent-manager/pull/3034. Go ACP package suite passed76.9s; server steering/capability tests passed; pinned real Claude queued-tool/cancel regression passed4s. API93 unit tests and5 Workers real-event tests passed. API and project-data typecheck; API lint; docs production build307pages; agent-context budget92rules all passed. Surgical API guard disable failed the real Workers event delivery test while4controls passed; restored5pass. Shared guard surgical disable failed actualmodelhumanstop assertion while genuinecancel passed. All local reviewers completed and follow-up findings addressed. Original reproduction VMs strictlydeleted via API; node listing confirms onlypreexistingsleepingCloudflare node remains.

CI46607966925 attempt2 passed on2605eccf4; only initial PR Evidence failure was missing literal repository paths in the PR body, corrected before rerun. Sonar quality gate passed but reported test-helper cognitive complexity; extracted focused helpers, retained timing/native/model assertions and cancel control, pinned real adapter tests passed4.65s. Candidate staging Worker2605eccf4 published08:44:39Z (versionca1502aa-33d3-4233-b46a-0c49a177b534,100%); read-only Cloudflare script check confirms the queue guard. Fresh GCP e2-medium node01M8RCQB2EBH0NP0PM6KCS2RQM heartbeat08:51:53Z; task01M8RCQ3WF9PV75RW37CRXJSRT validation underway. Candidate authenticated Playwright projects/overview/settings smoke all200 with no page errors. Staging workflow46607958152 remains in Health Check; no waiver received.

### Candidate live verification, 2026-12-01 08:54–09:03 UTC

Worker2605eccf4 and fresh VM agent release23884c734. Targettask01M8RCQ3WF9PV75RW37CRXJSRT, chat737de9eb-81c1-4c0d-8d55-1da32a4b4ed7, workspace01M8RCY5GGB81RF2DTYMPD5T1T, agent01M8RCYREZ8A381FR3VCAYS1CX, node01M8RCQB2EBH0NP0PM6KCS2RQM. Read-only D1 confirms exact agent_version and heartbeat; session activity reports steeringSupported=false.

- Three direct steer requests while paired tools ran (08:54:58Z,08:55:50Z,08:55:51Z) each recorded queued_fallback. Both tools completed08:56:32Z, FIXED_WORK_COMPLETE, no errors.
- Driver task01M8RD04A6QDQC6ABVNVAK1YJA, chatfd406b39-802d-4481-9a6b-45860adcf871, workspace01M8RD8PNXQH5T4Y6QDCXNBPES, node01M8RD0BA9DA9G28YQY7Z47DZE (both small GCP e2-medium; no Hetzner). Real MCP publish_channel_event events9f204e3c-3de1-4cf0-932a-36037b7fab25 (09:00:11Z),24a95edc-85cd-4b19-a6f2-d4cd52f8f81b (09:00:25Z),dbfceeed-290d-4a54-9257-dfdb4f18a6ed (09:00:37Z) on steer-fixed.verify while target's first tool ran08:59:19–09:02:20Z. Wake696144eb-0501-42ef-986a-8f8450d6c061 recorded queued_fallback. Later events coalesced behind the pending wake and were read by pull after turn completion; do not claim they were injected mid-turn.
- Native6375a40c-a51c-44dc-a2ed-26d723007459.jsonl: first paired tool result09:02:20.371Z and second09:02:20.478Z both is_error=false. Agent printed FIXED_REPEAT_WORK_COMPLETE and acknowledged all3 deliveries09:02:24–25Z (696144eb-0501-42ef-986a-8f8450d6c061,94904cad-3dac-4094-87ea-f9884e1de69c,42f6b668-e15c-4a55-9db5-eb3002a6f03f). Native transcript117rows before genuinecontrol: no false human-stop text or user-interruption marker.
- Postfix genuine /cancel09:02:58.979Z interrupted a new running Bash control. Native09:02:59.846Z contains `[Request interrupted by user for tool use]`; expected genuine-stop tool error09:02:59.838Z. This is separate from the preceding no-signal notice test.
- Candidate authenticated browser projects/overview/settings all200 with no page errors. Stagingworkflow46607958152 deployed code and containers, then failed only Health Check after30waits. Green staging or coordinator-confirmed waiver still required. Existing ask remains open/unanswered09:00; do not merge.

### Rollout review follow-up

GitHub Codex P1 discussion_r4751492275 found persisted agent_sessions.agent_type can remain stale after browser select_agent. A separate live inventory probe would still race a switch. Use additive host steering.interruptionSafe capability and require true before sending; old hosts queue until refreshed. Patched hosts check current harness atomically at final admission. Remove redundant persisted-identity dependency so safe Claude→Codex switches retain live steering. Test real browser dispatcher Codex/OpenCode→Claude switch with stale prior safe decision, and real Workers path with old host missing safety bit. Receipt reconciliation stays unchanged.

Both candidate validation nodes strictly deleted through API after native capture; node listing09:04Z confirms only the preexisting sleeping Cloudflare node remains. Final rollout follow-up checks:95APIunit,7Workers realpath cases, APItypecheck, sharedbuild, focusedESLint and Go capability/sharedfixturepass. Actual browser select_agent test covers Codex and OpenCode successfulsteer→Claude switch→stale earlier safe decision refusedunclaimed, noadapterI/O/nointerruption, racepass1.56s; surgicalClaudeguarddisable failsbothswitchedcases whilepriorlivesteerspass. SurgicalAPIcapabilityconjunctdisable failsold-hostmissingflag cases (unit and realWorkers), restoredpass. Docs updated for oldhostsqueueall untilrefreshed. Finalreviewfollow-up completedPASS.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3034 merged on 2026-12-08 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 5 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3034's description and comments, not re-run here.
