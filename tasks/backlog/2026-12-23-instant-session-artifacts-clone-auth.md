# Instant sessions cannot clone Artifacts-backed projects on staging2

## Problem

On staging2 (2026-12-23, while verifying PR #3244), an Instant (cf-container) session for the
Artifacts-backed project `test-project` (`01M7M62YQ2XRZ6HYT1VYJ3WDS2`) failed before the agent
started. Task `01MAHYJBSRQ5MBXRNRQBK6BQ4C` ended `failed` with:

`standalone git clone failed: exit status 128 ... fatal: could not read Username for
'https://<account>.artifacts.cloudflare.net/git/default/test-project-....git': No such device or address`

The standalone vm-agent clone had no credentials for the Artifacts remote, so git prompted for a
username in a non-interactive process.

## Context

- Started through `POST /api/projects/:projectId/sessions/start` with the project's only profile
  (`Claude Code`, runtime `cf-container`), as `staging2-test-user`.
- Not caused by PR #3244 (Library MCP tools only change `apps/api` MCP handlers).
- Check whether the Instant path (`services/instant-session.ts`, `standalone_workspace.go`
  `cloneStandaloneRepository`) supplies Artifacts git credentials the way the VM bootstrap does.

## Acceptance Criteria

- [ ] Root cause identified with logs (staging2 Worker + container logs for the task above)
- [ ] An Instant session on an Artifacts-backed project clones and starts the agent
- [ ] Regression test covering the Instant clone credential path for Artifacts remotes
