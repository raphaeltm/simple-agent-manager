# Own Mac: AI calls and Codex renewal through the chat's local listener

## Problem

On rented VMs a chat's coding agent reaches SAM's AI proxy, an own key at a custom address and the
Codex sign-in renewal through the chat's local SAM tools listener, which adds the workspace
credential. Standalone starts (own machines, Instant) do not get that route: they are recorded as
`runtime_not_covered` and start as before. On an own Mac the machine service (root) already runs
each chat's SAM tools listener and keeps its tokens out of the workspace account's reach, so it can
carry these calls the same way.

## Approach

- **Shared part (standalone starts).** `prepareAIRoute` asks a hook (`SamToolsConfig.MachineAIRoute`)
  for a route when the start is standalone and the machine offers one. The hook is wired in
  `internal/server/sam_tools.go` only when `SAM_SLOT_AI_ROUTE=1`; it calls the machine broker at
  `POST /slots/{ws}/ai-route` with the slot secret (`samtools.RequestMachineRoute`). With no hook the
  start is recorded `runtime_not_covered` as before (Instant, own Linux).
  - SAM mode or own key at a custom address with the route down: the start is refused with a
    readable sentence (`machine_route_unavailable`).
  - Codex subscription with the route down: the agent starts, the chat shows that renewal is
    unavailable on this machine and why, and the start is recorded (`renewal_unavailable`).
  - Plain own key: unchanged.
- **Machine service.**
  - Keeps the workspace credential per slot in the root-only slot record: written at slot create,
    replaced at restart and when the slot's agent hands over a token it took on (from a checkpoint
    or a renewal), removed with the slot.
  - The hand-over (`POST /slots/{ws}/workspace-token`, slot secret as Bearer) is kept only if the
    token's signature verifies against SAM's keys for this workspace, it is the kept copy's
    generation or the slot's recorded run, and it expires later. Every refusal has a named reason and
    is logged. The AI route reports when it is about to send an expired token.
  - Adds the AI and Codex renewal routes to the chat's `samtools.Proxy` (`Config.AIAdmit`).
  - Each chat gets a random AI key (distinct prefix from the SAM tools stand-in) and a random path
    segment in its renewal address; both compared in constant time; Bearer or x-api-key on AI paths
    only.
  - Refuses the SAM tools stand-in on AI paths, the AI key on `/mcp`, another chat's key, and a
    missing or wrong renewal segment.
  - Offered on Macs only (`SamToolsNeedsStandIn`); own Linux slots get `SAM_SLOT_AI_ROUTE=0`.

## Sign-in × route table (driven through the real start path)

| Sign-in                     | Route up                                               | Route down                                                |
| --------------------------- | ------------------------------------------------------ | --------------------------------------------------------- |
| SAM AI proxy                | local base address + chat AI key; calls reach SAM      | start refused, readable sentence, `refused` record        |
| Codex subscription          | local renewal address with chat segment; renewal works | starts; chat line "renewal is unavailable…"; log + record |
| Own key at a custom address | local base address + chat AI key; calls reach SAM      | start refused, readable sentence, `refused` record        |
| Plain own key               | unchanged (own key, no route asked)                    | unchanged                                                 |

## Acceptance criteria

- [ ] Standalone starts with a machine route open the route for SAM mode, own key at a custom
      address and Codex renewal (`TestMachineAIRoute_EverySignInWithTheRouteUpAndDown`)
- [ ] Route down: SAM mode and own-key-at-address refuse with a sentence; Codex starts with a chat
      line and a record; plain own key unchanged (same table)
- [ ] No hook: `runtime_not_covered` as before (`TestSamToolsConfigAsksTheMachineServiceOnlyWhenItOffersTheRoute`)
- [x] The machine service keeps one root-only copy of the workspace credential per slot, replaced at
      restart and on a hand-over from the slot's agent (`TestMacAIRouteFollowsTheKeptWorkspaceCredential`).
      The slot agent also keeps it in `<slot>/state/state.db`, encrypted with a key derived from the
      slot secret
- [x] A handed-over token is kept only if its signature verifies, it is of the kept generation or
      the recorded run, and it expires later; forged, other-workspace, node-scoped, expired,
      retired-generation, no-generation and earlier-expiry tokens are refused with named reasons
      (`TestMacKeptCredentialFollowsHandedOverCredentials`)
- [x] The slot's agent hands over the token a checkpoint gave it, through the real hibernate
      handler; a failed hand-over is retried at the next heartbeat, a final refusal is not; a rented
      VM's agent hands nothing over (`TestMachineSlotHandsTheCheckpointsCredentialToTheMachine`,
      `TestMachineSlotRetriesAFailedHandOverAndStopsOnARefusal`, `TestRentedVMAgentHandsNothingToAMachine`).
      Paired on the shared `samtools` contract: the server package imports the machine package, so
      one test cannot hold both real sides
- [x] The AI route reports an expired token it is about to send (`TestMacAIRouteNamesAnExpiredCredential`)
- [x] The new tests fail on `c786acf0c` (before the hand-over)
- [ ] A restart replaces the kept credential only for a run that is not older than the recorded one
      (`TestMacRestartKeepsOnlyANewerRunsToken`)
- [ ] Concurrent grants share one key, and a listener reopened during a grant keeps it
      (`TestMacConcurrentGrantsShareOneKey`, `TestMacRedeliveryKeepsAKeyGrantedWhileItsListenerOpened`);
      a grant that wrote nothing answers an error (`TestMacGrantOverlappingAStopWritesNothing`)
- [ ] Calls are refused for a stopped chat, a deleting slot, while the packet filter is down, and a
      renewal on a chat granted only a model route (`TestMacAIRouteRefusesOnTheRecord`)
- [ ] Refusal answers, reports and logs on the renewal path never contain the path or segment
      (`TestRenewalSegmentIsNeverShown`, `TestMacRenewalRefusalsDoNotShowTheSegment`)
- [ ] Where the machine route applies, `SAM_AI_PROXY_LOCAL_ENABLED=false` is not applied and the start
      is recorded `switched_off_not_applied` (`TestMachineAIRoute_SwitchedOffIsNotApplied`)
- [ ] Credential separation: SAM tools stand-in refused on AI paths, AI key refused on `/mcp`,
      another chat's key refused, renewal segment required (`TestMacAIRouteKeepsCredentialsApart`,
      `TestMacAIRouteCarriesAChatsCodexRenewal`, `TestAIAdmitDecidesForTheAIAndRenewalRoutesOnly`)
- [ ] AI proxy address must stay on the chat's SAM host, at grant and per call
      (`TestMacAIRouteStopsWhenTheChatsHostChanges`, `TestMacAIRouteRefusals`)
- [ ] Route offered on Macs only (`TestAIRouteIsOfferedOnAMacOnly`)
- [ ] Every guard deleted once and its test reddened
- [ ] `go build`, `go vet`, `gofmt`, `go test` pass for machine, samtools, acp, config, server
- [ ] Docs: `architecture/security.md`, `reference/vm-agent.md`

## Rollout

- Slots created before this change keep the direct key until their slot agent restarts: an older
  slot agent has no `SAM_SLOT_AI_ROUTE` and reads it as false.
- Renewals pass through the broker unchanged, as on main. An earlier commit on this branch had
  the broker keep renewed tokens; the hand-over replaces it, and only slot agents from this change
  use the AI route (`SAM_SLOT_AI_ROUTE`).
- `codexRefreshTarget` ignores any path prefix on the control plane endpoint. That is fine for SAM's
  `api.<domain>`, which has none.

## Live proof on a Mac

- [ ] Another account's POST to a chat's `/ai/...` and to its renewal path is refused at connect
- [ ] The chat's own key gets through
- [ ] A wrong key gets 401
- [ ] A slot created before the update stays on the direct key; a new slot gets the route
- [ ] (i) After a turn, the slot record's token expiry has moved, and an AI answer arrives after the
      creation token's original expiry (short lifetime, test-only tree)
- [ ] (ii) One long turn past half-life: a real renewal through the broker, handed over and kept

## Open questions

- Own Linux machines and Instant still start standalone chats with the direct configuration
  (recorded `runtime_not_covered`).
- The slot agent itself still receives the workspace credential from SAM when the slot is created.
