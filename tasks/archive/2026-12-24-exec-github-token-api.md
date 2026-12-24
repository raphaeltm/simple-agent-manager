# Fresh GitHub token per command through exec_with_secrets (1 of 3: API)

Give `exec_with_secrets` a `github: { access: "read" | "write" }` option that mints a scoped GitHub token for one job. Design and history: SAM idea `01M5R26EGEJ1PS1STCH8S9MWWY` (iteration 2). Parts 2 and 3: `2026-12-24-exec-github-token-vm-agent.md`, `2026-12-24-remove-gh-wrapper-and-start-token.md`.

## Findings on main `bb0b44c70`

- The only mint is `POST /api/workspaces/:id/git-token` (`apps/api/src/routes/workspaces/runtime-git-token.ts`). It checks the owner's current access to the exact repository, adds the project's Repository Access repositories, applies the profile policy, and calls `getInstallationToken` (`packages/repo-hosting/src/github-app-tokens.ts`).
- `resolveWorkspaceGitHubTokenOptions` reads the profile from `workspaces.agent_profile_hint`. The running session can use another profile. It also requires the policy's profile to belong to the running user, so a project profile owned by a teammate has its custom policy silently ignored and the token gets every permission. `profileValidForRunCondition` is the correct predicate.
- VM agents decode the start request with `DisallowUnknownFields`, so a new body field breaks every older agent (rule 54). Minted values must travel as `managedEnv` and `env`, the way `SAM_OIDC_TOKEN` does.
- The VM wrapper (`installGhWrapper`) refreshes through `git credential fill`; the Instant shim calls the helper directly. Both replace an injected `GH_TOKEN` unless told otherwise.
- The design's job-level git helper answers for any host, so `git clone https://other.example/…` would hand over the token. It must be bound to `https://github.com`, which also leaves the helper for the SAM Git remote (#3218) working inside the job.
- GitHub's published schema has two permissions with no `read` level: `workflows` and `profile`. A read downgrade must drop them.
- Handler failures all become one message with no log line.

- VM containers already set SAM's own credential helper and `credential.useHttpPath` through `GIT_CONFIG_COUNT` in their environment. Numbered `GIT_CONFIG_*` entries from the API would replace them inside a job, so the job uses `GIT_CONFIG_PARAMETERS` (what `git -c` sets), checked with git 2.24 and 2.56.

## Checklist

- [x] One shared mint operation: authorize the repository, then mint. `/git-token` uses it with the workspace's profile hint and unchanged responses. exec uses it with the running session's profile. It takes no MCP types, so approved commands could call it later.
- [x] Policy lookup takes an explicit profile and accepts project profiles owned by a teammate.
- [x] Read tokens: the installation's granted permissions downgraded to read, capped by the profile policy.
- [x] Write tokens: as the profile allows; refused when the profile grants no write.
- [x] A cached token that would expire before the job's timeout is replaced, up to GitHub's one hour.
- [x] Refusals name a specific reason and write one structured log line. No fallback to another token.
- [x] Job environment: `GH_TOKEN`, `GITHUB_TOKEN`, the encoded forms for redaction, the git config bound to github.com, and the Instant shim marker.
- [x] `idempotencyKey` required for write. Selecting or overriding the injected names together with `github` is refused; otherwise `github` wins over a stored `GH_TOKEN`.
- [x] Instant shim uses the injected token when the marker is set.
- [x] Tool description, `get_instructions`, onboarding text and public docs.

## Acceptance criteria

- [x] `gh` through the real VM wrapper and the real Instant shim, and `git credential fill`, all see the injected token inside a job and not a different ambient one. The API and Go tests share one job environment fixture.
- [x] After repository access is revoked the next command is refused with the specific reason and no installation token is requested; the owner control still succeeds. Real SQL.
- [x] The session's profile beats the workspace hint.
- [x] A read request sends only read permissions, including `checks` when granted, and never `workflows`.
- [x] A printed token is stored as `[REDACTED]`, raw and Basic-encoded.
- [x] A write without `idempotencyKey` is refused, and a retry with the same key does not run again.
- [x] Requests without `github` keep the same payload and fingerprint.
- Staging in one VM session and one Instant session: required before merge, recorded in the "Staging Verification Evidence" and "Staging video" sections of PR #3249.

## Review outcome

Six local reviews found no critical defect. Fixed in the branch: no test drove the credential helper's profile limit; a chat without a profile got more than its workspace; GitHub rate limits sent as 403 read as lost access; a failed cache write failed the token; a refused retry claimed the first attempt never ran.

Accepted: an Instant container started before the new shim gives `gh` the workspace's token, as it does today, until it restarts on the current image. Refusing the job there would break running sessions.
