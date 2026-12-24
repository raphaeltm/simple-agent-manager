# Fresh GitHub token per command (2 of 3: VM agent job handling)

Makes ordinary `gh` use through `exec_with_secrets` practical. Follows `2026-12-24-exec-github-token-api.md`. Design: SAM idea `01M5R26EGEJ1PS1STCH8S9MWWY`.

## Findings on main `bb0b44c70`

- `start` always answers `running`, so each command costs two tool calls.
- `SECRET_EXEC_MAX_ACTIVE` (8) is shared by every workspace on the node.
- `redactPersistedText` runs over serialized JSON. A match that ends inside an escape breaks the record, and every later status call returns 503. `RedactJobOutput` guards approved commands only.
- `sensitiveSnapshot…` exclusions miss `~/.git-credentials` and `~/.config/git/credentials`.
- The Worker discards the VM agent's status and message.
- Older agents reject unknown body fields, so `waitMs` must travel where they ignore it (query string).

## Checklist

- [ ] Bounded `waitMs` on start and status, below the Worker's request timeout. Older agents ignore it.
- [ ] Per-workspace job budget under the node ceiling.
- [ ] Persisted scrubber never breaks stored JSON, and pattern redaction is reported separately from exact-value redaction.
- [ ] Git credential files excluded from sleep snapshots.
- [ ] Specific VM error codes reach the agent.
- [ ] `environmentMode` is not `legacy` only because a minted name is absent from the container.
- [ ] Docs.

## Acceptance criteria

- [ ] A quick command returns its result from the start call; a slow one returns `running` and finishes by polling.
- [ ] One workspace cannot use the whole node's budget; another workspace still runs.
- [ ] Output containing `API_TOKEN="x"` and `Bearer …` is stored as valid JSON and readable.
- [ ] A new API works with an older agent, and a new agent with an older API.
- [ ] Verified on staging, VM and Instant.
