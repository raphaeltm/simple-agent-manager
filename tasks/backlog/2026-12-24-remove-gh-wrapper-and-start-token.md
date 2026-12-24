# Fresh GitHub token per command (3 of 3: remove the wrapper, shim and start-time token)

Starts only after parts 1 and 2 are merged and verified on staging. Design: SAM idea `01M5R26EGEJ1PS1STCH8S9MWWY`.

## Checklist

- [ ] Remove `installGhWrapper` and the Instant `gh` shim. A shim left in a restored container is removed at startup.
- [ ] The agent's `GH_TOKEN` is the standard "requires exec_with_secrets" placeholder. A user's own `GH_TOKEN` variable still wins.
- [ ] Remove the `GH_TOKEN` fallback in `sam-env.sh`.
- [ ] `get_credential_status` describes the new path.
- [ ] Repository agent instructions that call `gh` directly use the new path. `pnpm quality:agent-context-budget --check` passes.
- [ ] Older VM agents, already-built containers and running sessions keep working (rule 54).
- [ ] Rebase over the terminal removal (#3246), which also edits `bootstrap.go`.

## Acceptance criteria

- [ ] On staging, a fresh agent session finds the path from its instructions alone and completes one `gh pr view` and one write through `exec_with_secrets`, on VM and Instant.
- [ ] `git fetch` and `git push` still work from the agent shell.

Out of scope: git transport stays ambient, approved commands are unchanged.
