# Fresh GitHub token per command (3 of 3: remove the wrapper, shim and start-time token)

Starts only after parts 1 and 2 are merged and verified on staging. Design: SAM idea `01M5R26EGEJ1PS1STCH8S9MWWY`.

## Checklist

- [x] Remove `installGhWrapper` and the Instant `gh` shim. An Instant container that already has the shim keeps the vm-agent that installed it, so nothing has to delete it.
- [x] The agent's `GH_TOKEN` is the standard "requires exec_with_secrets" placeholder. A user's own `GH_TOKEN` variable still wins.
- [x] Remove the `GH_TOKEN` fallback in `sam-env.sh`.
- [x] `get_credential_status` describes the new path.
- [x] Repository agent instructions that call `gh` directly use the new path. `pnpm quality:agent-context-budget --check` passes.
- [x] Older VM agents, already-built containers and running sessions keep working (rule 54).
- [x] Rebase over the terminal removal (#3246), which also edits `bootstrap.go`.

## Acceptance criteria

Both are checked on staging before merge; the evidence is in the pull request.

- [ ] On staging, a fresh agent session finds the path from its instructions alone and completes one `gh pr view` and one write through `exec_with_secrets`, on VM and Instant.
- [ ] `git fetch` and `git push` still work from the agent shell.

Out of scope: git transport stays ambient, approved commands are unchanged.

## Compatibility (rule 54)

| Situation                               | What happens                                                                                                                                             |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent already running                   | Keeps the environment it started with.                                                                                                                   |
| VM container built earlier              | Keeps its `gh` wrapper, which asks git. In a job, git answers with the job's token, so the job's access holds. A new agent process gets the placeholder. |
| Instant container with the earlier shim | It keeps its earlier vm-agent and shim until it is replaced; a job's marker makes the shim use the job's token.                                          |
| Earlier vm-agent, current API           | Unchanged: it still installs its wrapper or shim, and jobs work through them.                                                                            |

`TestGitHubJobEnvironmentReachesGhAndGitOnEveryRuntime` runs both runtimes with and without the earlier scripts.

## Notes

- Human terminals were removed in #3246, so no shell needs the "no placeholder" exception from the design.
- `gh` was allowed in the vm-agent's own workspace commands but nothing called it, so it is gone from that list.
- Accepted effect: a tool that reads `GH_TOKEN` for anonymous-capable downloads sends the placeholder and gets a 401. Setting a `GH_TOKEN` variable, or running it through `exec_with_secrets` with `github`, fixes that.
- An approved command that calls `gh` loses the wrapper's token in new workspaces. Approved commands are unchanged by design; `guides/secret-execution.md` says to reserve a GitHub token as the key.
- `gh auth setup-git` in the shell makes git ask `gh`, which only has the placeholder. The instructions and the credential status say not to run it; the troubleshooting guide has the undo.
