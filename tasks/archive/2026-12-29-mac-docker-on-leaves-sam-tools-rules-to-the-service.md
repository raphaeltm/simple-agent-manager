# Own Mac: `machine docker on` should leave the SAM tools rules to the service

## Problem

`switchOn` (`packages/vm-agent/internal/machine/mac_docker.go`) calls `newAccountLauncher` to make
sure the cloud metadata rule covers Docker's user. Since PR #3341 that also reloads the SAM tools
sub-anchor (`loadFilter` → `loadAnchorsLocked` → `reloadSamToolsRulesLocked`) from the CLI's own
read of the given-out numbers. The `numbering` mutex only orders callers inside one process, so a
number the running service gives out between the CLI's read and its load can lose its rules until
the service's next check (default 15 s). That check closes every listener, and a later check loads
the rules again.

## Context

Found by the security review of PR #3341 (LOW). The listener's caller check still refuses other
accounts' requests, and root still holds the ports, so this costs availability for one check
interval, not access.

## Acceptance Criteria

- [x] `docker on` loads only the anchor's own rules (the metadata rule) and enables pf, and never
      writes the SAM tools sub-anchor; or listing and loading take a lock shared across processes
- [x] A test proves the CLI path leaves an existing sub-anchor untouched, and fails with the old call
- [x] The metadata rule still covers Docker's user when an earlier service version runs

## Done

`switchOn` loads only the anchor's own rules (`loadOwnRules`) and enables the packet filter. Unit test:
`mac_docker_switch_test.go`; on a real Mac: `TestDockerOnARealMac` compares the sub-anchor before and after.
