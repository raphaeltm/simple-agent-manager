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
- What the installs leave in the home folder is already left out of a sleeping chat's backup
  (`.local/bin`, `.local/lib`, `.local/share/uv`, `.npm-global`; `session_snapshot_archive.go`).

## Checklist

- [x] Antigravity installer: Mac archive with its digest, `shasum`; start without `--uid=` on a Mac
- [x] Vibe and Amp: one uv setup (`uv_install.sh`), pinned as in the Instant image, into the agent's own
      folder where `SAM_AGENT_HOME` is set; the old folders in a devcontainer
- [x] Amp corrections run from the same file as the Instant image
- [x] Remove the refusal on a Mac
- [x] Install manifest, its check, and the list of embedded installers
- [x] Tests with stand-ins, and one that installs and starts the real agents
- [x] Help page
- [x] Real install and start on a rented Mac and on Linux without root
- [ ] Staging: the three agents in real chats on the Mac; Vibe and Amp on a cloud machine
- [ ] Reviews, video, PR

## Acceptance criteria

- On a Mac, each of the three installs in the pinned version, starts, and opens a session.
- A second chat start does not install again.
- Cloud machines keep `/usr/local/bin`, `/opt/uv-tools` and `/opt/uv-python`.
- A changed download is refused before it runs.
