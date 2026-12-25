---
title: Project Files
description: Browse a project's remote repository by branch and review what an agent changed — a diff against the default branch — without provisioning a workspace.
---

The **Files** tab on a project lets you browse the project's remote git repository and review changes **by branch, without starting a workspace**. It works for both GitHub-connected projects and SAM-native [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/) repositories.

## Why it exists

SAM agents do their work on branches (each task works on its own output branch, which appears here once the agent pushes it). Previously, seeing those files meant provisioning a workspace. The Files tab lets you review an agent's output — **what changed versus the default branch** — instantly, on mobile, with no VM.

This is now the fastest first stop after an agent finishes: open the output branch in **Changes**, decide whether the work is directionally right, then only open a workspace if you need to run commands or make manual edits. If the branch isn't listed, the agent hasn't pushed it yet; SAM doesn't push for it, so ask the agent to.

## Two modes

Selecting a branch gives you two views:

- **Changes** (default for any non-default branch): the files changed versus the default branch, each expandable to a diff. This is the fastest way to review what an agent produced. Arriving from a task's branch opens here automatically.
- **Browse**: the full file tree at the selected branch — navigate directories, open any file with syntax highlighting, and search files by name.

On the default branch there are no changes to show, so the view defaults to Browse.

## What you can do

- **Switch branches** — the default branch is listed first; agent output branches are selectable like any other.
- **Review a diff** — per-file additions/deletions and a unified diff, with a "view whole file" jump into Browse.
- **Open files** — text with syntax highlighting, Markdown rendered (with a source toggle), images previewed, and large or binary files offered as a download.
- **Search by name** — fuzzy filename search across the whole tree at the selected branch.
- **Deep-link** — the URL captures the branch, mode, and path, so a link opens exactly the file or diff you were viewing (for anyone with access to the project and its repository).

## Access

Browsing is read-only and requires access to the project. For GitHub-backed projects, access is additionally gated by your own GitHub permission on the repository — the same intersection SAM enforces everywhere, so losing repository access also removes your ability to browse it here.

GitLab-backed project browsing follows the same product model: repository access is user-scoped, and SAM uses the connected user's GitLab authorization rather than borrowing another project member's identity.

## Notes

- Content search across arbitrary branches is not available yet; search matches file **names**.
- Very large diffs or trees may be truncated by the provider; the UI indicates when this happens.
- Artifacts-backed browsing uses a shallow clone performed inside the SAM API Worker; it is gated behind the same `ARTIFACTS_ENABLED` flag as Artifacts project creation.

## Configuration (self-hosting)

| Variable                        | Default   | Purpose                                                                            |
| ------------------------------- | --------- | ---------------------------------------------------------------------------------- |
| `REPO_BROWSE_MAX_INLINE_BYTES`  | `1000000` | Max bytes to inline as text in the file viewer; larger files stream as a download. |
| `REPO_BROWSE_MAX_COMPARE_FILES` | `300`     | Max changed files returned by an Artifacts diff before the result is truncated.    |

SAM-native (Artifacts) repositories also have safety limits for **Browse** and **Changes**, read by
`packages/repo-hosting/src/repo-browse/artifacts-budget.ts`. Reaching one shows the message
described in [When browsing reaches a limit](#when-browsing-reaches-a-limit).

| Variable                              | Default            | Purpose                                                        |
| ------------------------------------- | ------------------ | -------------------------------------------------------------- |
| `ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES` | `4194304` (4 MiB)  | Bytes downloaded from the repository for one request           |
| `ARTIFACTS_BROWSE_MAX_EXPANDED_BYTES` | `8388608` (8 MiB)  | Bytes after decompressing what was downloaded                  |
| `ARTIFACTS_BROWSE_MAX_OBJECT_BYTES`   | `1048576` (1 MiB)  | Size of any one file or git object read                        |
| `ARTIFACTS_BROWSE_MAX_OBJECTS`        | `10000`            | Git objects (files, folders, commits) one request may visit    |
| `ARTIFACTS_BROWSE_MAX_DIFF_BYTES`     | `131072` (128 KiB) | Text compared when building a diff                             |
| `ARTIFACTS_BROWSE_MAX_DIFF_EDITS`     | `512`              | Edits in one file's diff                                       |
| `ARTIFACTS_BROWSE_MAX_CONCURRENT`     | `1`                | Browse requests one Worker instance runs at once (others wait) |
| `ARTIFACTS_BROWSE_TIMEOUT_MS`         | `15000`            | Time one browse request may take                               |

## When browsing reaches a limit

For SAM-native repositories, Browse and Changes have safety limits. If a repository or comparison exceeds them, Files shows an explanation and asks you to open the repository in a workspace. It does not show an empty repository or claim that there are no changes. Large individual files, many paths, or a complex diff can reach a limit even when the downloaded repository is small.

If browsing is busy, try again shortly. A timed-out request also offers the workspace alternative. These limits apply to reading and downloading files through Files as well.

## Save an experiment in SAM

Ask the agent to “save this experiment in SAM and give me the branch and commit.” In another chat in the same project, give the agent those two values and ask it to continue from that commit.

When SAM Git is available, GitHub and GitLab projects keep their usual checkout and get an empty internal repository. Existing projects get it when a new workspace starts. The agent can use the `sam` remote (`sam-internal` if the name is taken). Internal-only projects already use SAM as `origin`. The Files tab still shows the primary repository.

The first push copies the branch’s history into the project. Later pushes to an external host can also include those commits. Nothing automatically syncs the two repositories. Workspace sleep keeps its own snapshot.

If the agent reports no internal remote, check whether SAM Git is enabled and whether the project owner has reached the repository limit. Start a fresh workspace after resolving the issue. If the first push exceeds [Cloudflare’s limits](https://developers.cloudflare.com/artifacts/platform/limits/), ask the agent to push an earlier ancestor to a new experiment branch and advance it in smaller steps. A single oversized file or root commit may still prevent the transfer. Verify the final commit before handing it off.
