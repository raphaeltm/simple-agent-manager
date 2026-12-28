# Take a slot's workspace tokens on an own machine only from SAM

Found by the security review of PR #3328 (`tasks/active/2026-12-27-own-machine-mac-agent-start-up-protection.md`).
The details are on idea `01MATRZ4F0CXJC1EDZR7DK17CX`.

## Goal

In a workspace slot on a person's own machine (Linux or Mac), the agent's start-up credential is meant only for
calls through the machine's broker. Every workspace token the agent uses should be one SAM delivered for that
workspace. Instant containers, where the start-up credential is the workspace's token, keep their behaviour.

## Acceptance Criteria

- [ ] In a slot, the agent uses only SAM-delivered tokens as the workspace's callback token, in every place that
      chooses one
- [ ] Instant keeps its current behaviour, with a control test in standalone mode without a broker
- [ ] Tests cover the paths listed on the idea
