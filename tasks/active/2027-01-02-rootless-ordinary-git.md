# One ordinary account for the rented rootless VM checkout

## Problem and scope

The host clone is root-owned while the Dev Containers CLI runs as the configured ordinary Docker account. A strict initializeCommand that writes into the checkout and runs Git fails. Clone-only handoff also fails branch selection, submodules, SAM remote setup and history repair. Start from main 9351653ce, not the split-owner experiment.

SAM task 01MBBGTCJF0P1ZANZ6JVV31VEG; parent 01MB8GF7RKJXTQ5XG40NNCP350. Coordinate on `feature.rented-rootless-01mbbgp2`. Shared default-on checklist: [preconditions](../backlog/2026-12-29-rootless-docker-default-on-preconditions.md), reference only. Rootless remains opt-in. No production changes. Parent owns combined managed staging test and rollout.

## Preflight

Classes: business-logic-change, cross-component-change, security-sensitive-change, docs-sync-change, infra-change. No new external service contract, dependency, setting or default.

Trace: server `provisionWorkspaceRuntime` takes the existing workspace lifecycle lock → records root device/inode with `createOwnedWorkspaceRoot` → bootstrap `ensureRepositoryReady` → host clone/branches/submodules/SAM remote → volume population → ordinary `devcontainerCLI` and initializeCommand → container Git/history compatibility. Container edits live in the separate named volume; an already-populated volume is never repopulated. Own-machine and Instant standalone clone paths are separate and unchanged. Regular rented Docker retains its identity.

Threat boundary: rented VM belongs to one user; ordinary checkout must never cause privileged Git execution. Host agent credentials stay outside ordinary subprocess environments. Existing root-owned legacy checkouts are preserved without recursive chown, permission widening, replacing their root or re-cloning over edits. Rootless host Git always uses the ordinary account, including when a legacy clone rejects it; best-effort remote behavior stays best-effort. History repair that cannot run fails visibly. No global safe.directory bypass.

Evidence: Library ordinary-user-git.md (01MBAKY2JTAGHGAVC53CFTN4ZB), corrected tests ZIP (01MBAKY47AEB8ZR1EAXZ89G0N9), prior staging failure 01MB8ME1QJSYKAHN0BDAE9N06Z, idea 01MB0BV7W8SAPRQ62Z26CJPD12. Local `sudo -n id` confirms separate identities can be exercised; Go 1.26.12 available. Existing root-identity deletion incident is retained in rule 06-vm-agent-patterns. Comparison experiments are evidence, not implementation patches.

## Correctness model before coding

Depth 2: reuse the existing workspace lifecycle lock and process-group cancellation; no new writer or interleaving protocol. Provision, retry/restart and deletion serialize under that lock (`workspace_provisioning.go`); systemd kills the agent's remaining children. Test cancellation actually kills download helpers before cleanup. Escalate if a new unguarded writer is found. No TLC claim.

| Actor/state/event                            | Guard                                                    | Next state and durable effect                                                                                                   | Observable property                                                                           |
| -------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Provision/empty root/start                   | Valid non-root configured account; lifecycle lock held   | Write sibling unfinished marker, clear entries in place, hand empty root to ordinary account using open descriptor, clone as it | Device/inode unchanged; all Git files ordinary-owned; no widened write permissions            |
| Clone/partial/failure or cancellation        | Git and helpers have ended                               | Clear entries in place; keep unfinished marker                                                                                  | Retry cannot mistake partial .git for success; no later helper writes                         |
| Retry/unfinished marker                      | Same lifecycle lock                                      | Clear incomplete contents, repeat ordinary clone                                                                                | Eventual usable clone after transient failure                                                 |
| Process crash/partial clone/restart          | Marker remains outside checkout                          | Repeat clone before exposing workspace                                                                                          | No half clone accepted                                                                        |
| Clone/completed/restart                      | .git present, marker absent                              | No handoff, clear, clone or worktree mutation; remote configured as ordinary                                                    | Local edits and inode preserved, no privileged Git                                            |
| Legacy checkout/restart                      | .git present, no marker                                  | Preserve ownership and edits; ordinary Git may refuse legacy ownership                                                          | Never switch to privileged Git or erase legacy work; legacy write limitation remains explicit |
| CLI/new ordinary checkout/build              | Repository config directory ordinary-writable            | Ordinary hook writes and uses Git; repository Features lockfile may be written                                                  | Build consumes generated host content; strict Git check succeeds                              |
| CLI/legacy or generated default config/build | Not an ordinary-owned repository configuration directory | Keep existing lockfile safeguards                                                                                               | No permission widening or misleading writable notice                                          |
| Delete/after provision, retry or restart     | Existing lifecycle lock plus recorded device/inode proof | Existing cleanup removes only recorded root, containers and volume                                                              | Ordinary ownership does not revoke host cleanup authority                                     |
| Delete/identity mismatch                     | Recorded root no longer matches                          | Existing refusal                                                                                                                | No deletion outside proven resources                                                          |

Assumptions: parent directories are controlled by host agent and traversable; one VM user's ordinary Docker account is trusted for that user's workload, not control-plane credentials. No automatic migration of legacy ownership. Finite tests cover these transitions, plus rejected users and regular control; they do not prove all OS schedules.

## Plan and acceptance

- [ ] One explicit configuration-aware host Git launcher used for clone, both branch cases, submodules, SAM remote and full-history repair, with a built environment and combined credential/process-group attributes.
- [ ] Fresh empty root handoff in place; unfinished marker, failure/cancellation cleanup and retries preserved. Existing checkouts and working volumes untouched.
- [ ] Writable Features lockfile behavior and accurate boot/error notices; read-only legacy/default controls.
- [ ] Real Git lifecycle regression tests with separate identities, strict initializeCommand through real CLI, branches, authenticated filtering, history, submodules, conflicting SAM remote, missing user, failures, cancellation, restarts and inode cleanup. Demonstrate failing controls.
- [ ] Docs updated with fresh writable case, legacy limitations and unchanged threat boundary.
- [ ] Relevant lint/typecheck/test/build and Go race/coverage; local specialist reviews and task completion validation.
- [ ] Draft then ready PR, exact-head CI and Sonar verdict, CodeRabbit manual request/wait, review findings addressed.
- [ ] Own staging service lease: disposable fresh managed rootless node, strict hook write + Git check and actual build consumption, normal startup, edit/Git restart persistence, cleanup, regular Docker control. Restore settings; delete only own test resources; annotated Library MP4. Under $1 incremental compute, bounded trial; estimate from billed/provider metrics before provisioning.
- [ ] Merge only with every gate passed; monitor main CI, deliver exact PR/evidence/limitations to parent and complete SAM task.
