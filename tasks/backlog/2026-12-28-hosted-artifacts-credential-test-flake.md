# Flaky TestHostedArtifactsCredentialProtocols under a loaded full run

## Problem

`TestHostedArtifactsCredentialProtocols/standalone_response/http`
(`packages/vm-agent/internal/server/git_credential_hosted_ports_test.go:52`) failed once during a full
`go test -count=1 ./...` of `packages/vm-agent` with `status 401, callback calls 0; want 204/1`. Run alone
three times (`-count=3 -run TestHostedArtifactsCredentialProtocols`) it passed every time.

## Context

Seen on 2026-12-28 on branch `sam/build-local-sam-tools-d3sj5v` (local SAM tools proxy), which does not
touch the git credential paths. The same run logged i/o timeouts in the upload tests, so the machine was
under load. A time-dependent token or deadline in the test fixture is the first suspect.

## Acceptance Criteria

- [ ] Find what makes the standalone response case answer 401 under load (token lifetime, deadline, shared state)
- [ ] Fix the test or the code so the case is deterministic
- [ ] Verify with `go test -race -count=20 -run TestHostedArtifactsCredentialProtocols ./internal/server` plus a full-package run
