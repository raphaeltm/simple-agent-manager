# Own Linux machines: SAM AI proxy through the machine service

Part 3 of task 01MAYEXBFEZGFWHHN99M8QQCBD (taken over by 01MAYW18NF7ZF7V5STWH8G0PEF). Builds on
#3340 (rented VMs) and #3382 (own Macs, machine-service route). Idea 01MAXAHEFM7GTP8V7VBYKQZ26A.
Replaces the earlier in-slot listener design on `sam/own-linux-local-ai-route`, which conflicted
with #3382 and was not merged (option B, chosen by the coordinator).

## Problem

On a person's own Linux machine a chat on SAM's AI proxy, an own key at a custom address or a Codex
subscription still gave its coding agent the workspace credential as its AI key (`prepareAIRoute`
recorded `runtime_not_covered`). #3382 moved own Macs onto the machine service's route; Linux slots
were told `SAM_SLOT_AI_ROUTE=0`.

## Research

- The machine service already keeps each Linux chat's SAM tools listener in the slot container's
  network namespace and the workspace credential in the root-only slot record (#3382 machinery is
  launcher-agnostic: `grantAIRoute`, `aiRouteTarget`, `withAIRoute`, `serveAIRoute`).
- The only Mac gate was `offersAIRoute`, which reused `SamToolsNeedsStandIn`. That answer also
  decides SAM tools admission (false on Linux: the namespace decides), so flipping it would change
  admission. Condition (offer the route) and signal (stand-in admission) diverge on Linux (rule 74).
- The slot agent side (`SAM_SLOT_AI_ROUTE` -> `MachineAIRoute`, `prepareAIRoute`) has no launcher
  logic and is already tested: `TestSamToolsConfigAsksTheMachineServiceOnlyWhenItOffersTheRoute`
  (server), `TestMachineAIRoute_*` (acp), and the `runtime_not_covered` fallback
  (`session_host_ai_route_test.go`, `session_host_ai_route_own_signin_test.go`).
- `SAM_SLOT_AI_ROUTE` is written into the slot environment at every start (`slots.environment`,
  `writePrivate`), so an old slot agent learns of the route only at its next start.

## Implementation Checklist

- [x] `Launcher.CarriesAIRoute()`, separate from `SamToolsNeedsStandIn`; true for the Mac account
      launcher and the Linux container launcher; `offersAIRoute` reads it
- [x] Most AI-route machine tests run on the Mac and own Linux rigs (the restart and rollout tests are Linux only, `TestMacAIRouteRefusesOnTheRecord` Mac only, over shared code); per-launcher expectation for
      the AI key on `/mcp` (Mac 401; Linux admitted and forwarded with the chat's SAM tools token, never the AI key)
- [x] Restart tests through the broker grant: slot start (new namespace) and machine-service
      restart keep the route (`sam_tools_ai_restart_test.go`)
- [x] Rollout test: a slot started without the route keeps the direct key until its next start
      (`sam_tools_ai_rollout_test.go`)
- [x] Discrimination: reopen path without the AI route reddens all three; slot env written only once
      reddens only the rollout test
- [x] Docs: security architecture, VM agent reference, CLAUDE.md
- [x] The own Linux test launcher takes `SamToolsNeedsStandIn`/`CarriesAIRoute` from the real `containerLauncher`;
      flipping `containerLauncher.CarriesAIRoute()` reddens 13 AI-route tests (go-specialist HIGH)
- [x] Rollout test runs the updated service's real `adopt` + `keep` before asserting the old slot was left alone
- [x] Sleep/wake: the sleeping chat's route reaches nothing; the woken workspace gets a new route with its own
      credential (`TestAIRouteEndsWithSleepAndComesBackAfterTheWake`, both rigs). The sleep half has three
      layers (record cleared, listeners closed, per-call lookup of the live slot); removing the first two still passes
- [x] A recorded chat with no listener is refused `chat_tools_not_open`
      (`TestAIRouteIsRefusedForARecordedChatWithoutAListener`, both rigs)
- [x] Race runs machine and acp pass; vet linux+darwin clean; `pnpm quality:go-optional-fields` 0 findings
- [ ] Race run server (rerun with a longer timeout; the default 10 min cut it off)
- [x] security-auditor: PASS, doc wording fixed (`/mcp` token, Mac-only refusal, stale line); one further point moved to an idea
- [x] go-specialist: HIGH (real launcher untested) and MEDIUM (rollout without re-adopt) fixed
- [x] task-completion-validator: FAIL at 83792cc29, all fixed; PASS at bd42df941 (three LOW wording notes, applied)
- [ ] Live check on an existing own Linux machine on staging (plan agreed with the coordinator first)

## Acceptance Criteria

- [ ] A SAM AI proxy chat on an own Linux slot gets the listener's local address and its own AI key;
      the workspace credential is not in its environment or configuration; model calls reach SAM
      with the workspace credential
- [ ] Instant unchanged (`runtime_not_covered`); own Macs unchanged
- [ ] A slot agent started before the change keeps its direct key until its next start
- [ ] Plain own-key chats unchanged in their sign-in configuration (their environment on own Linux also gets loopback `NO_PROXY` entries, `acp/session_host_sam_tools.go`)
