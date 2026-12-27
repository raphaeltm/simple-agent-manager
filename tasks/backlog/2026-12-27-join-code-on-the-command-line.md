# The join code of a machine is on a command line

## Problem

The command that adds a machine is `curl … | sudo sh -s -- --code <code>` (`apps/api/src/routes/machines.ts`).
Until the installer has used the code, after it downloaded the agent, every other user of that computer can
read it with `ps`. Someone there could add their own computer with it first and would then receive the
owner's chats. The code works once and for 15 minutes, so this needs another person who is signed in to the
same computer at that moment.

## Context

Found by the security review of own Macs (PR #3293). The same command is used on Linux since #3290. The
security page only says that the code is worthless soon after it appears on the command line.

## Acceptance Criteria

- [ ] The code is on no command line, for example
      `{ printf 'SAM_JOIN_CODE=%s\n' <code>; curl -fsSL <script>; } | sudo sh`; the script already reads
      that variable
- [ ] Tried on Linux and on a Mac, with a password prompt from `sudo`
- [ ] The security page and the help page describe the new command
