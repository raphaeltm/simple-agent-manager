# Local AI proxy route: agents that use SAM as AI provider call a local address (rented VMs)

SAM task: 01MAYEXBFEZGFWHHN99M8QQCBD. Idea: 01MAXAHEFM7GTP8V7VBYKQZ26A (decision, design, findings).

## Problem

Decision (Raphaël, 2026-12-28): a coding agent holds no SAM credential. It calls a local address, and
the trusted side adds the credential. Done for SAM tools on rented VMs (#3329) and own Linux machines
(#3336). This task does the same for AI calls when the agent uses SAM's AI proxy (`providerMode`
`sam`), on rented VMs. Own Linux machines follow in a second PR; own Macs and Instant are other tasks.

Scope after the merge with #3348 (2026-12-29): the proxy exemptions for the local address and each Codex
process's SAM tools entry apply to rented VMs (keyed on the start having a devcontainer) and to Instant
(keyed on the internal SAM tools address). Own Linux machines and own Macs start exactly as on `main`
(`TestSamToolsProxy_OwnMachineStartKeepsItsEarlierEnvironment`). Own Macs get both in #3382
(`sam/mac-local-ai-route`), own Linux machines in the own Linux PR (`sam/own-linux-local-ai-route`),
each with its own tests and live proof.

## Research findings

- Harnesses with a SAM AI proxy entry: Claude Code and Codex (`proxyEnvDescriptors`).
- The credential environment was built before the listener opened (`prepareAgentStartup`, then
  `prepareSamToolsProxy`), so the listener has to open earlier.
- Both CLIs send their key only in `Authorization: Bearer`, send no `Origin`, and call one model path
  each (checked by running the pinned CLIs).
- The SAM tools listener, its namespace checks and the relay guard can be shared; the guard works by
  port, so it covers AI calls without a change.
- A chat with SAM as AI provider cannot answer without an AI key, so a route that cannot open has to
  stop the start with a message instead of starting an agent that fails later.
- Counts of stored records were taken before turning host networking and the other conditions into
  refusals; they are on the idea.
- `AI_PROXY_REQUEST_BODY_MAX_BYTES` (1 MiB) stays the request limit; the listener adds none.

## Implementation checklist

- [x] `internal/samtools/ai_route.go`: exact list of forwarded calls, stand-in key, credential headers
      dropped, one provider's route per chat
- [x] `acp/session_host_ai_route.go`: route decided before the credential environment is built; local
      address and stand-in for environment and Codex `config.toml`
- [x] One listener for both routes; either one alone opens it
- [x] Every failure stops the start with its own stored reason and a message saying what to change
- [x] `SAM_AI_PROXY_LOCAL_ENABLED` (default on), separate from the SAM tools switch; each start with it
      off is recorded; removal tracked in `tasks/backlog/2026-12-28-remove-ai-proxy-local-switch.md`
- [x] Test in the switched-off configuration (rule 69)
- [x] The stand-in is refused by the real API routes, next to a control with a real credential
- [x] The pinned CLIs run against the real listener in CI
- [x] Other provider modes unchanged (control test)
- [x] Benchmark for AI calls next to the SAM tools one
- [x] Docs: security.md, vm-agent.md, env-reference
- [x] Codex chats of one workspace share `~/.codex/config.toml`: each process gets its own chat's
      addresses in `CODEX_CONFIG` (checked against the pinned adapter in CI)
- [x] The SAM tools decision reuses the AI route's listener and never closes it
- [x] One failed namespace inspection is retried
- [x] The AI route closes when the agent stops, crashes for good or fails to start
- [x] `127.0.0.1,localhost` added to `NO_PROXY`: the pinned CLIs send loopback calls to a configured
      `HTTP_PROXY` otherwise
- [x] Upgrade requests are never forwarded
- [x] Worker and VM agent tests read one agent-key fixture (`tests/fixtures/agent-key-sam-ai-proxy-v1.json`)
- [x] The listener refuses a call that carries another key, and closes at every new start
      (`TestAIRouteRefusesACallWithAnotherKey`, `TestAIRoute_ClosesWhenAnotherAgentStartsWithoutAStop`)

## Acceptance criteria

- [x] The agent's environment, arguments and configuration files hold no workspace credential
      (`TestAIRoute_AgentHoldsOnlyAStandInAndItsCallsStillReachTheModel`)
- [x] The stand-in alone is refused and the same call through the listener works (same test, and
      `apps/api/tests/unit/routes/ai-local-route-stand-in.test.ts`)
- [x] Streaming, long replies, prompts of several MB and cancellation work through the listener. SAM's own
      1 MiB request limit still answers 413 to larger prompts, with or without the listener
      (`TestAIRouteStreamsAndCancels`, `TestAIRouteCarriesLargePromptsAndLongReplies`,
      `TestAIRoutePassesARefusalOfAnUnfinishedUpload`)
- [x] Own API key and subscription starts are identical with the route on and off
      (`TestAIRoute_OtherProviderModesAreUnchanged`)

Live proof on staging (both harnesses: model reply with a tool call, sleep and wake, presence checks,
video, clean-up) is recorded in PR #3340 for its final commit. The PR does not merge without it.

## Local evidence

Each guard was removed once; only its own tests failed. The table is in the PR.
