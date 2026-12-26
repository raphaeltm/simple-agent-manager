# Sleep Snapshots Do Not Exclude Every Harness's Login File

## Problem

Sleep snapshots leave credential files out by name (`homeExcludeFiles` in
`packages/vm-agent/internal/server/session_snapshot_archive.go`). The list covers Claude Code and
Codex, but not the login files other harnesses write inside the folders that hold their
conversations. If one exists it is saved to R2 with the session and restored on wake.

## Context

Found by the security review of PR #3283 (2026-12-25). It predates that PR: those folders were
already saved. Snapshots are private to the installation and expire after the retention period.

Candidates to verify against each harness's documentation or source before excluding:

- `~/.gemini/oauth_creds.json` (and any other Google account file Gemini CLI or Antigravity writes)
- `~/.local/share/opencode/auth.json`
- `~/.local/share/amp/secrets.json`
- Mistral Vibe's login file under `~/.vibe`, if it has one

## Acceptance Criteria

- [ ] Each supported harness's credential files are listed from primary sources
- [ ] They are excluded on capture and skipped on restore, in both runtimes, including when the
      state folder is moved with an environment variable
- [ ] SAM's credential injection still signs the agent in after a wake, for each harness whose file
      is newly excluded, or the exclusion is not made
- [ ] A test fails if a listed file enters the archive
