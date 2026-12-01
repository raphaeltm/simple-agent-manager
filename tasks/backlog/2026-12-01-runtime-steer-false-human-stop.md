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
- Initial staging2 peer-message reproduction: task `01M8R8YMXPRG44H3GQ224C9YW5`, driver `01M8R965DS1B7YFP8QZ6K2P3ZQ`. Three peer events reached a running Claude task at 07:53:42 and 07:54:12Z on 2026-12-01; it read/acked them and continued. Native transcript contains no user-stop marker; Bash results say moved to background and not interrupted. Generic project-event variant and genuine-stop control remain.
- Existing real-adapter regression checks steer arrival and eventual completion, without checking model-facing content or a real cancel control.

Assumptions to verify: whether a user-interrupt marker exists; whether another synthetic harness signal causes the false hold; whether every harness preserves stop/steer distinction. Reuse existing queues and capability mechanisms. Documentation changes depend on the verified remedy.

## Checklist

- [ ] Reproduce through real staging event/agent-message path while Claude is running.
- [ ] Capture native transcript and ACP/delivery evidence, including a genuine user-stop control.
- [ ] Identify the trigger with evidence and choose the smallest complete fix.
- [ ] Audit Claude, Codex, OpenCode and other installed harnesses; preserve safe steering.
- [ ] Add regression through the real delivery path, prove discrimination, preserve genuine stop.
- [ ] Update affected public behavior documentation.
- [ ] Run appropriate tests, lint, typecheck, build and quality checks.
- [ ] Local specialist review: completion, Go, tests, constitution, docs; Cloudflare if API touched.
- [ ] Deploy candidate to staging; require green workflow or coordinator-provided explicit waiver; verify multiple notices and completion on a fresh VM.
- [ ] Clean up reproduction/validation workspaces and VMs, release lease.
- [ ] CI, CodeRabbit request/wait, resolve findings, merge when gates pass.
- [ ] Monitor production deploy and perform read-only deployed-version check.
- [ ] Note PR URL on idea; complete idea only after production deploy; report to coordinator.

## Acceptance

Model-facing steers contain no human-stop signal; a genuine stop interrupts. Several mid-turn notices leave a staging Claude task working through completion. Safe steering remains for other harnesses. Production version contains the merged fix. Record evidence without secrets or raw debug dumps.

## References and constraints

Rules 13, 27, 39, 61, 62 and 25. Prior implementation: `tasks/archive/2026-11-05-live-steering-claude-codex-opencode.md`. Staging health-check bot block is tracked by PR #3014 and existing ask `01M8R81V4Q5376Y1TCTW1AQMZ6`: no duplicate ask, no merge on red staging absent coordinator-confirmed scoped waiver.
