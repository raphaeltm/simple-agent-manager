# Fresh GitHub token per command (2 of 3: VM agent job handling)

Makes ordinary `gh` use through `exec_with_secrets` practical. Follows `2026-12-24-exec-github-token-api.md`. Design: SAM idea `01M5R26EGEJ1PS1STCH8S9MWWY`.

## Findings on main `bb0b44c70`

- `start` always answers `running`, so each command costs two tool calls.
- `SECRET_EXEC_MAX_ACTIVE` (8) is shared by every workspace on the node.
- `redactPersistedText` runs over serialized JSON. A match that ends inside an escape breaks the record, and every later status call returns 503. `RedactJobOutput` guards approved commands only.
- Snapshot exclusions already cover `~/.git-credentials` but miss `~/.config/git/credentials`. Restore rejects archives holding a path in `homeExcludeFiles`, so the new entry is capture-only: snapshots taken earlier must still wake.
- The Worker discards the VM agent's status and message.
- Older agents reject unknown body fields, so `waitMs` must travel where they ignore it (query string).

## Checklist

- [x] Bounded `waitMs` on start and status, below the Worker's request timeout. Older agents ignore it.
- [x] Per-workspace job budget under the node ceiling.
- [x] Persisted scrubber never breaks stored JSON, and pattern redaction is reported separately from exact-value redaction.
- [x] Git credential files excluded from sleep snapshots.
- [x] Specific VM error codes reach the agent.
- [x] `environmentMode` is not `legacy` only because a minted name is absent from the container.
- [x] Docs.

## Acceptance criteria

- [x] A quick command returns its result from the start call; a slow one returns `running` and finishes by polling.
- [x] One workspace cannot use the whole node's budget; another workspace still runs.
- [x] Output containing `API_TOKEN="x"` and `Bearer …` is stored as valid JSON and readable.
- [x] A new API works with an older agent, and a new agent with an older API.
- [ ] Verified on staging, VM and Instant.

## Limits and their worst case (rule 81)

- `waitMs`: the Worker caps it at half its request timeout (7.5 s of 15 s), the VM agent at 8 s. It only delays an answer; it never bounds the command, which keeps its own `timeoutMs`.
- `SECRET_EXEC_MAX_ACTIVE_PER_WORKSPACE` = 6 of the node's 8. One workspace loses 2 places it could use before; in return a second workspace always has 2. A refused start names `workspace_busy` or `node_busy` and starts nothing.

## Compatibility

| API | VM agent | Behaviour                                                                                                                                                                                                 |
| --- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| new | old      | `waitMs` is an unknown query parameter, so the call answers `running` and the agent polls. No `code`: 429 is read as `node_busy`, everything else keeps the general message. `patternRedacted` is absent. |
| old | new      | No `waitMs`, so no wait. The extra `code` and `patternRedacted` fields are ignored.                                                                                                                       |
