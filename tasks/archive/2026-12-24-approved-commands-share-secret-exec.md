# Run approved commands on the exec_with_secrets code and return redacted output

Requested by Raphaël on 2026-12-24: approved commands "should use the same code under the hood as exec with secrets", with "the outputs ... just redacted appropriately". Idea `01M86SF2WQ4XJRTEG93SB1SHE1`.

Stacked on `sam/exec-github-token-vm-agent` (task `01MAJWAD9JRY1DHV0YMZBNK2BW`, part 2 of 3), which adds `RedactCommandOutput`, `CompleteJobRedacted` and the persisted-JSON filter this work uses. That part merged as #3254. Ownership agreed with that task: it does not edit `secretexec/runner.go` or `approved_commands_*.go`.

## Layer map (before this change)

| Layer                 | exec_with_secrets                                                                            | Approved commands                                                          | Shared?                             | Decision                                                                                                                                  |
| --------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| API tool              | `routes/mcp/secret-exec-tools.ts`                                                            | `routes/mcp/approved-command-tools.ts`                                     | Separate                            | Deliberate: one takes a caller's command, the other only a name and `requestId`.                                                          |
| API to VM transport   | `proxySecretExecOnVm`                                                                        | `proxyApprovedCommandOnVm`                                                 | Shared (`proxyWorkspaceJobOnVm`)    | Keep.                                                                                                                                     |
| Admission             | Session scope; selected secrets                                                              | Owner approval, prerequisite chain, one run per chat, D1 fence             | Separate                            | Deliberate.                                                                                                                               |
| Launch environment    | Container env files, managed env, selected secrets                                           | Container env plus the reserved key only                                   | Separate values, same stdin framing | Deliberate: the owner approved an argv, so no other value is added.                                                                       |
| VM request decoding   | Strict single JSON object                                                                    | Same code, copied                                                          | **Duplicate**                       | Share.                                                                                                                                    |
| VM job lifetime       | Timeout context plus `TrackSecretExecution` lease and test seam                              | Same code, copied (plus a task match)                                      | **Duplicate**                       | Share the lease; keep the task match.                                                                                                     |
| Runner call           | docker exec arguments, supervisor, grace periods, `secretexec.Run`                           | Same code, copied                                                          | **Duplicate**                       | Share.                                                                                                                                    |
| Output handling       | Exact values, then `RedactCommandOutput`; reports `redacted`, `patternRedacted`, `truncated` | Keyed: discarded. Unkeyed: `diagredact.Text` + `RedactJobOutput`, no flags | **Divergent**                       | Share. Approved commands also mask what follows a word such as `password:`, as unkeyed ones already did, because SAM stores their output. |
| Persistence on the VM | `CompleteJobRedacted` in `vm_jobs`                                                           | `CompleteJob` in `vm_jobs`, plus callback state                            | **Divergent write**                 | Share the write. The callback state is deliberate: SAM must learn the outcome without a poll.                                             |
| Persistence in SAM    | None (the result is the tool answer)                                                         | D1 run row, bounded output tail                                            | Separate                            | Deliberate: a pass unlocks other commands.                                                                                                |
| Limits                | 64 KiB per stream from the start; 8 per machine, 6 per workspace                             | 32 KiB per stream from the end; 8 per machine, 1 per chat                  | Same helper, own values             | Deliberate: the output crosses a callback capped at 256 KiB and is stored in D1.                                                          |
| Shutdown wait         | Cancel all, wait for each                                                                    | Same code, copied                                                          | **Duplicate**                       | Share.                                                                                                                                    |
| Error reporting       | Coded refusals to the caller                                                                 | Terminal `reason`, or "checking outcome"                                   | Separate                            | Deliberate: an unknown outcome must be reconciled, never retried.                                                                         |

Also found: a keyed run hides its `reason` ("dirty", "setup_failed") behind a fixed "Command failed". That belonged to discarding output, so it goes too. Output is lost when the command changes the checkout, times out or is cancelled, because it is read after the Git check; exec_with_secrets keeps it.

## Checklist

- [x] One helper runs a process in a session's container for both features
- [x] One helper redacts a result for both features; `diagredact`/`RedactJobOutput` path removed
- [x] Keyed command output returned with the key replaced; flags reported to the agent and stored
- [x] Output kept on failure, timeout, cancellation and changed checkout
- [x] Discard path removed from the runner and supervisor
- [x] Shared strict decoding, lease and shutdown wait
- [x] API stores keyed output and flags (migration), and reports the real reason for keyed runs
- [x] Wording: docs, approval screen, admin settings, tool description, inbox request
- [x] Tests: VM entry point, API integration on real SQL, guard deleted once
- [x] Visual audit of the approval screen, mobile and desktop
- [x] Local security review confirms or corrects the risk statement: right for a hostile script, materially worse for accidents, so Raphaël was asked and chose to return the output with the fixes and warnings

Staging evidence (a real keyed run on a VM, the Instant refusal and the annotated MP4) blocks the merge and is recorded in [PR 3251](https://github.com/raphaeltm/simple-agent-manager/pull/3251), so it can match the final commit.

## Acceptance criteria

- [x] A keyed approved command that prints its key returns its output with `[REDACTED]`; neither the agent's result, the VM job record, the callback nor the D1 row contains the value
- [x] The result says when a value was redacted and when output was cut
- [x] exec_with_secrets keeps its contract. Its redaction now also covers a trimmed secret, each line of 20 or more characters of a multi-line secret, and known credential shapes
- [x] Who can approve, what a pass means, the dependency chain and the clean-commit check are unchanged
- [x] No text tells people to use only low-risk keys; the actual risk is stated plainly

## Rollout

New runs need the current VM agent (`commandVersionIssue`), so an older node refuses them with "This workspace needs the current VM agent". Approvals of revisions with a key now record that the owner agreed to returned output (`GRANT_AUTHORITY_SNAPSHOT_SQL` in `services/approved-commands/identity.ts`). Approvals from before lack that mark, including any the old Worker writes during the update, so they are not current: the whole revision, including its commands without a key, needs a new approval. Approving a key also requires `outputReturned: true`, so a page opened before the update cannot approve under the old warning. A run of such a revision that is in progress during the update is cancelled or recorded as interrupted. Any other run in progress on an older node finishes with its pass or fail. Instant has never supported approved commands (`handleApprovedCommandStart` answers 409).
