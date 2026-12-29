# Install the coding agent once per rented VM

SAM task `01MAYQXCNRXFW5RRRR90S5VCKF`. Raphaël approved shipping it on 2026-12-28, once every gate has passed.

## Problem

Every new workspace container on a rented VM installs its coding agent from the network, although
the VM installed the same pinned version minutes earlier. All installs on a VM also wait for each
other (`agentInstallGate`, `packages/vm-agent/internal/acp/gateway.go`).

Goal: a container that needs an agent this VM already has gets it in about 1 to 3 s, without the
network. The present install stays as the fallback: a missing, damaged or incompatible copy never
stops a chat from starting.

## Findings

- Production, 7 days (read-only, session lifecycle events): 450 Claude installs, 57 of them the
  first on their VM; 218 Codex installs, 40 first. So 82 to 87% of installs could use a copy, and
  few VMs need one before their first install.
- Measured by hand with local Docker: npm install of Claude 13.7 to 14.5 s, Codex runtime 10.7 s
  plus two checks of 2.5 s. Unpacking a stored copy into a container: Claude 1.5 s (4.2 s with a
  cold page cache), Codex 0.7 s.
- SAM's own workspace container is `privileged` (`writeDefaultDevcontainerConfigForMode`,
  `internal/bootstrap`), so its root could remount a read-only mount as writable.
- Only rented VMs install through Docker. Instant and own machines take
  `installAgentBinaryLocal` / `InstallShared` and are not affected (rule 61).
- Gemini compiles native code for the image it is installed on; the other agents are not plain npm.

## Decisions

- **Copy, not mount.** Each container owns its files, so no container can change what another
  runs, and an agent update or a repository's own version affects only its container. It needs no
  mounts, so it also fits rootless Docker (task `01MAXWP019CG3PGNFC01HDQ69E`).
- **Prepare after the first network install, in the background**, not at VM boot: the first chat
  then does not compete for the network and disk, and VMs that never run an agent do no work.
- **Build in a throwaway container** from SAM's default image with the same pins and checks, never
  from a workspace. No mounts, no capabilities, low CPU weight, first to be killed for memory.
- **Store** in a root-only folder; the file name carries the archive's SHA-256 and appears by one
  rename. The digest is checked while copying, before anything is activated.
- **Scope:** Claude, Codex npm packages, SAM's Codex runtime.

## Checklist

- [x] Store, prepare, copy, fallback (`agent_copy.go`), scripts per agent (`agent_copy_specs.go`)
- [x] Configuration and wiring for rented VMs only
- [x] Source and duration in logs and the session lifecycle event
- [x] Tests with a fake Docker: every fallback, damaged copy, concurrency, stale files, disk limit
- [x] Tests with real Docker: Claude, Codex, no Node, old Node, musl, other user, own version,
      isolation between containers, an updated agent, a workspace image with the default one's name
- [x] SAM's Codex runtime copied in real Docker with files from a real installation (2026-12-28).
      CI only checks its scripts, because it has no installation to download from
- [x] A chat start really uses the copy, and only rented VMs keep copies
      (`TestEnsureAgentInstalledUsesTheCopy`, `TestNewServerKeepsAgentCopiesOnRentedVMsOnly`)
- [x] Measurements before and after, and under bad conditions (local; a real VM below)
- A real VM does not silently fail to prepare (CPU weight), and logs say so if it does: checked on
  staging before merge, evidence in PR #3345
- [x] Docs: env-reference, configuration, `2026-02-20-agent-session-startup-optimization.md` Phase 2
- Local reviews, staging with a start and a wake, video, cleanup: merge gates, evidence in PR #3345

## Acceptance criteria

- [x] A later container on the same VM gets Claude or Codex without network access:
      `TestIntegration_AgentCopy_RealAgents/*/offline_*`, `TestIntegration_AgentCopy_CodexRuntime`
- [x] With a missing, damaged, half-written or incompatible copy the network install still runs:
      `TestAgentCopyFallsBackToNetwork`, `TestAgentCopyLeavesTimeForTheNetworkInstall`, the musl and Node cases
- [x] A change to the agent in one container is not visible in another, nor in the stored copy:
      `containers_do_not_share_files`
- [x] An image with its own agent keeps it, exactly as with the network install:
      `command_of_the_repository_is_kept`
- [x] Copies into different containers do not wait for each other or for a network install:
      `TestAgentCopyConcurrentContainers`
- [x] Old versions are removed; no copy is prepared below the free disk limit:
      `TestAgentCopyPreparationKeepsOneVersionAndNoLeftovers`, `TestAgentCopyNeedsFreeDiskSpace`
- [x] An agent restart during preparation leaves nothing that is used or that stays behind:
      `TestAgentCopyRestartRemovesUnfinishedFiles`, `TestAgentCopyPreparationTimesOut`,
      `TestAgentCopyStopEndsPreparations`, `TestIntegration_AgentCopy_StopRemovesTheContainer`

## Local measurements with this code

`ensureAgentInstalled`, the call a chat start makes, in new containers from SAM's default image;
8 CPUs, local Docker 20.10 with overlay2. Milliseconds.

| Case                      | Claude before      | Claude after     | Codex before        | Codex after      |
| ------------------------- | ------------------ | ---------------- | ------------------- | ---------------- |
| First container on the VM | 10144              | 10244, 10768     | 19296               | 16677            |
| Later containers          | 10440, 10261, 9894 | 2300, 2267, 2297 | 16442, 13424, 16687 | 3468, 3470, 3509 |
| No network                | fails              | 2267             | fails               | 3478             |
| Page cache dropped        | not measured       | 5402             | not measured        | 6091             |
| Two at once               | not measured       | 2786, 2867       | not measured        | 3893, 3911       |
| 16 busy loops on 8 CPUs   | 53518, 50719       | 17062, 17337     | 20242, 17286        | 16748, 16760     |

Preparing in the background: Claude 27 s, Codex 25 s, at low CPU weight.

- Codex includes its check of every file, about 2.5 s, which stays.
- On a machine short of CPU Codex gains almost nothing. Copies can take many seconds there, so the
  time limit for one copy is 2 minutes.
- Images without Node 22, and Alpine images, keep the ordinary install: adding Node takes about a
  minute, which a copy cannot shorten. On images without curl and wget that install ends up with
  Node 18, because `n 22` fails unnoticed. That is so on main as well; idea
  `01MAYV12QZ4VXVN8YZ0GT6SM4V`.
