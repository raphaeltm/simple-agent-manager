# Remove the switch for the local AI proxy route

## Problem

Devcontainer agents that use SAM as their AI provider call the model through the chat's local
address (`packages/vm-agent/internal/acp/session_host_ai_route.go`). `SAM_AI_PROXY_LOCAL_ENABLED=false`
restores the earlier direct configuration. The switch exists only so that the route can be turned
off by itself while it is new (`DefaultSamAIProxyLocalEnabled` in
`packages/vm-agent/internal/config/sam_tools_proxy.go`; the branch is in `prepareAIRoute`).

## Context

Task `tasks/archive/2026-12-28-local-ai-proxy-route.md`, idea 01MAXAHEFM7GTP8V7VBYKQZ26A. Each start
with the switch off is stored as a node warning ("Agent started with the workspace credential as its
AI key", `context.reason` `switched_off`).

## Acceptance Criteria

- [ ] The route has run in production in SAM AI proxy mode for at least a week, and the stored warnings
      show no `refused` start that the switch was needed for
- [ ] No stored `switched_off` start in the last week on staging or production
- [ ] A quiet week does not prove that no installation still sets the switch: a node that started no
      agent records nothing. Check the deploy configuration of staging and production for
      `SAM_AI_PROXY_LOCAL_ENABLED`, and name the switch's removal in the release notes, saying what a
      node that still sets it does on its next start (a host-network devcontainer start is refused
      if the local route cannot open)
- [ ] `SAM_AI_PROXY_LOCAL_ENABLED`, `SamAIProxyLocalEnabled`, `SamToolsConfig.AIRoute` and the
      `switched_off` branch are removed, with `TestAIRoute_TemporarySwitchHandsTheKeyOverAndRecordsIt`
- [ ] The security and VM agent reference docs and the env-reference skill no longer mention the switch
