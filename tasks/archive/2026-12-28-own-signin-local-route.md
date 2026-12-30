# Own sign-ins call SAM through the chat's local address (rented VMs)

## Problem

A chat in SAM AI proxy mode reaches SAM through a local listener
(`tasks/archive/2026-12-28-local-ai-proxy-route.md`). Two of a person's own sign-ins also call SAM's
API and were still configured with SAM's own address: a Codex subscription (sign-in renewal) and an
own API key at a custom address (the `*-passthrough` providers). They should use the same listener.

## Findings

- Codex reads one renewal address from `CODEX_REFRESH_TOKEN_URL_OVERRIDE` and can send no header there
  (`codexRefreshProxyEnv`, `apps/api/src/routes/codex-refresh.ts`). The pinned CLI accepts an http
  loopback address and honours `NO_PROXY` for it.
- An own key at a custom address is resolved and added by the Worker
  (`apps/api/src/routes/ai-proxy-passthrough-prepare.ts`); the workspace never receives it, so the
  agent can hold the stand-in there too.
- Codex with an own key at a custom address calls `/responses`, which the Worker's own-key routes do
  not serve. It failed before this change and still does; the listener forwards the call so the Worker
  can start serving it without a VM agent change. Deferred to
  `tasks/backlog/2026-12-28-codex-own-key-custom-address.md`.
- Codex subscription chats on rented VMs are in daily use. The listener is in no release yet, so nothing
  says how often it fails to open.

## Decision

A chat of either kind whose route cannot be opened starts as before and stores the reason, except an own
key whose address is on another host or that has no workspace credential: those are refused. Refusing is
the follow-up, with its condition, in `tasks/backlog/2026-12-28-sam-tools-proxy-fail-closed.md`.

## Checklist

- [x] The listener forwards the renewal and the own-key calls, by exact path, and nothing else
- [x] `prepareAIRoute` covers both uses; SAM AI proxy mode still refuses
- [x] Fallback and off-switch records, each with one reason
- [x] The pinned Codex CLI renews an expired sign-in at the local address (CI)
- [x] Security, VM agent reference and env-reference docs; follow-up tasks

## Acceptance Criteria

- [x] When the local address opens, neither kind of chat is given the workspace credential on a rented VM,
      an own-key chat gets the stand-in, and its calls reach SAM with the credential added, also
      after a credential renewal (`TestAIRoute_OwnSignInsHoldNoWorkspaceCredential`). SAM's API does not
      serve Codex own-key model calls yet (`tasks/backlog/2026-12-28-codex-own-key-custom-address.md`),
      so only the Claude Code own-key call can be shown working end to end
- [x] A route serves its own use only and closes with the agent (`TestAIRoute_OwnSignInRoutesServeTheirOwnUseOnly`)
- [x] A listener that cannot be opened, for each of its reasons, and the switch start the chat as before with
      one stored reason (`TestAIRoute_OwnSignInsTemporarilyFallBack_PendingFailClosed`); a foreign address or
      a missing credential does not start an own-key chat (`TestAIRoute_OwnKeyIsNeverSentElsewhere`)
- [x] Neither address is shown in an answer or a log (`TestAddressesWithACredentialAreNeverShown`,
      `TestAnswersThatCouldShowTheAddressAreWithheld`)

Live proof on staging is recorded in the pull request for its final commit; it does not merge without it.
