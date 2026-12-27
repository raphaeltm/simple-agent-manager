# Antigravity, Mistral Vibe and Amp on your own Mac

## Problem

PR #3293 added your own Mac. Our install scripts for Antigravity, Mistral Vibe and Amp were written for
Linux, so SAM refused these three on a Mac without anyone having looked whether they could run there.
Raphaël asked for the right versions to be set up and shown to install. A whole conversation is not
needed yet: there are no keys to test with.

## Research

- All three have Mac builds of the versions SAM pins (Antigravity 1.4.5, Vibe 2.25.8, acp-amp 0.1.3 with
  Amp CLI 0.0.1790261352-g2ab14a). There are newer versions; this task does not upgrade.
- Antigravity: the Mac archive is in `macos/`, not `linux/`, and holds the same two files. Its server ends
  with `Unknown command line flag 'uid'` when it gets the `--uid=` that the Linux build needs.
- Vibe and Amp: `getAgentCommandInfo` (`gateway.go`) wrote to `/usr/local/bin` and `/opt`, which only root
  may do. A chat on your own machine is not root, on a Mac or on Linux (`slotArgs`, `container.go`).
- Vibe and Amp ran the newest uv installer without a check; the Instant image pins uv 0.13.8 by digest.
- Amp, on every system: the correction of acp-amp was a Python program inside double quotes of the shell.
  The shell removed its quotes, so Python stopped with a SyntaxError and the first install failed. The next
  try found the commands there and went on without the corrections. The Instant image is not affected: it
  runs the program from a file.
- Amp got SAM's tool token on a command line. Every account of a Mac can read those, and SAM promises that
  no secret of a workspace is there (`security.md`). Our stdio bridge (`mcp-remote`) kept it in a variable,
  but Amp fills the variable in before it starts the bridge, and acp-amp gave Amp the whole configuration
  as an argument. Found by reading all command lines on the Mac while each agent ran. Claude Code, Gemini,
  OpenCode, Vibe and Antigravity had no secret there.
- Amp fills in `${NAME}` in the address and headers of a tool server from its environment (seen on the Mac
  with a local server). Whoever adds a server to a project could have had another member's Amp key sent to it.
- What the installs leave in the home folder is already left out of a sleeping chat's backup
  (`.local/bin`, `.local/lib`, `.local/share/uv`, `.npm-global`; `session_snapshot_archive.go`).

## Checklist

- [x] Antigravity installer: Mac archive with its digest, `shasum`; start without `--uid=` on a Mac
- [x] Vibe and Amp: one uv setup (`uv_install.sh`), pinned as in the Instant image, into the agent's own
      folder where `SAM_AGENT_HOME` is set; the old folders in a devcontainer
- [x] Amp corrections run from the same file as the Instant image
- [x] Amp gets its tool servers directly, in a file only its user can read; no bridge, and an Amp without
      this correction counts as not installed
- [x] Amp leaves out a tool server that has `${` in its address or a header
- [x] uv's installer can check its archive on a macOS without `sha256sum`; a uv that is there stays
- [x] Remove the refusal on a Mac
- [x] Install manifest, its check, and the list of embedded installers
- [x] Tests with stand-ins, and one that installs and starts the real agents
- [x] Help page
- [x] Real install and start on a rented Mac and on Linux without root: `TestAgentsInstallAndStartForReal`
      passed on 2026-12-27 on an M2 Mac (macOS 26.7.5) and on Linux x86_64, for Antigravity, Vibe, Amp, Claude
      Code, Gemini CLI and OpenCode. Before the change to Amp's tokens it failed on the Mac, for Amp only
- [x] An Amp with an earlier correction of ours is repaired. `--reinstall` alone is not enough: uv links the
      installed files to its cache, so the correction had changed the copy there too (Codex review)
- [x] Reviews
- Staging, the video of the final commit, CodeRabbit and the merge are recorded in PR #3315. It is not
  merged without them.

## Acceptance criteria

- On a Mac, each of the three installs in the pinned version, starts, and opens a session.
- A second chat start does not install again.
- No secret of SAM is on the command line of any program while an agent runs.
- Cloud machines keep `/usr/local/bin`, `/opt/uv-tools` and `/opt/uv-python`.
- A changed download is refused before it runs.
