# Isolate standalone agent process environments

> **Reconciliation 2026-12-28:** narrowed. #3304 removes the control-plane credentials
> `CALLBACK_TOKEN`, `CALLBACK_TOKEN_FILE` and `BOOTSTRAP_TOKEN` from every child process
> (`packages/vm-agent/internal/childenv/childenv.go`, used in `internal/acp/process_local.go:26`).
> That is a denylist: everything else in the VM agent's environment is still inherited.
>
> Still open: the inventory of ambient variables each agent needs, an allowlist in place of the
> denylist, canary and precedence tests, and the staging Instant check.

> **Reconciliation 2026-10-26:** Still open. Pointer correction: `os.Environ()` is passed in at
> `packages/vm-agent/internal/acp/process.go:415`, and `mergeProcessEnv` is `:499-527`. #2332
> (`faaf861ba`) added `protectManagedSecretEnv` for selected secret env vars; ambient inheritance
> is unchanged.

> **Reconciliation 2026-09-30 (weekly queue audit): partially shipped; still open.**
>
> - **Shipped:** duplicate-key canonicalization. `mergeProcessEnv` gives configured variables
>   deterministic precedence over ambient ones (`packages/vm-agent/internal/acp/process.go:469-497`;
>   PR #1757, 1063bf0ff, the same PR that filed this task).
> - **Still open:**
>   - The child still inherits the full ambient environment: `process.go:405` passes
>     `os.Environ()` into `mergeProcessEnv`. No allowlist or inventory of required variables yet.
>   - Canary-secret child-process tests and a direct precedence test (today only
>     `session_host_startup_path_test.go:42` exercises `mergeProcessEnv`, indirectly).
>   - Staging Instant verification across the supported agents and runtimes.

## Context

`startLocalProcess` currently constructs the child process environment with `append(os.Environ(), cfg.EnvVars...)`. As a result, every standalone agent process inherits all ambient `vm-agent` environment variables in addition to its configured variables.

A security review flagged this as a risk now that the outer container is the intended security boundary. This behavior is pre-existing and was not introduced by the Codex bwrap diff.

## Risk

Ambient inheritance may expose credentials, platform configuration, internal endpoints, or other host-level values to standalone agent processes that do not require them. It also makes each runtime's effective environment dependent on how `vm-agent` was launched, complicates auditing, and permits duplicate keys whose resolution can vary by consumer or ordering.

## Scope

Design and implement a separate, all-agent environment-isolation change:

- Inventory the ambient variables required by every standalone agent and runtime.
- Replace wholesale `os.Environ()` inheritance with an explicit allowlist of required ambient variables plus the assembled `cfg.EnvVars`.
- Canonicalize duplicate environment keys so each key has one deterministic final value, with clearly defined precedence.
- Add child-process tests that place a canary secret in the parent environment and prove it is unavailable to standalone child processes unless explicitly allowed or configured.
- Verify the behavior in staging using an Instant workspace, covering the supported standalone agents and runtimes.

This task must address the shared standalone process design rather than applying a Codex-only exception.

## Acceptance criteria

- The required ambient environment variables are documented for every supported standalone agent/runtime.
- Standalone child processes no longer inherit the complete ambient `vm-agent` environment.
- The child environment consists only of explicitly allowlisted ambient variables and assembled `cfg.EnvVars`.
- Duplicate keys are canonicalized with deterministic, tested precedence.
- Automated child-process tests demonstrate that a parent-only canary secret is not visible in the child.
- Tests cover explicitly allowlisted and explicitly configured variables to prevent required runtime behavior from regressing.
- Staging Instant verification confirms supported standalone agents/runtimes start and operate correctly with the isolated environment.
- The implementation and review notes explicitly preserve the finding's provenance: the ambient-inheritance behavior was pre-existing and was not introduced by the Codex bwrap diff.

## References

- `packages/vm-agent/internal/acp/process.go`
- `packages/vm-agent/internal/acp/session_host_startup.go`
