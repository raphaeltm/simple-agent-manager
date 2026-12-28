# Docker for the chats of a Mac, switched on by its owner

## Problem

Chats on a person's own Mac cannot use Docker. Raphaël decided on 2026-12-28: one Docker for the whole
Mac, optional, not run by root, shared by the chats. Idea `01MAX4AMHCEDBXZJECR2ZBE27C`.

## Research

- `accountLauncher` (`packages/vm-agent/internal/machine/accounts.go`) gives every chat a hidden user and
  a folder of its own (0700).
- Measured on an M2 Pro: Colima 0.10.3 with Lima 2.3.2 runs under launchd with nobody signed in. An Xcode
  build took 59.9 s with Docker idle and 62 s while another chat kept it busy (59 s without Docker).
- Docker's socket is made for its own user only, again at every start.
- A chat can give a file of root a second name in its folder, so rights must not be changed there as root.
- Two chats on the same project get the same Compose project name.

- Colima's virtual machine outlives Colima. A new Colima then says "already running" and leaves, so the service
  stops what is left before it starts.
- Colima's network refuses the metadata address by itself. SAM's firewall rule covers the rest of Docker's user.
- Opening 100,000 files to Docker takes 8.7 s, so the limit of two minutes is enough for about a million.

## Checklist

- [x] `machine docker on|off` with `--cpus`, `--memory`, `--disk`
- [x] Pinned programs, a hidden user, a launchd service, the socket for the chats' group
- [x] Project folders open in both directions, for new and existing chats, set as the chat's user
- [x] `DOCKER_HOST`, a Compose project name for each chat, Compose and Buildx plugins
- [x] A chat's containers, volumes and networks go when it sleeps or ends
- [x] Uninstall and updates of SAM include Docker
- [x] The metadata network stays closed to containers
- [x] Agent instructions, help page, security page
- [x] Live test on a real Mac: `TestDockerOnARealMac`
- [x] A real SAM chat on staging: Compose service, port link and an Xcode build next to it. After a real restart of the Mac, Docker and the container were back 17 s after the start with nobody signed in, and a chat that had slept could use Docker again

## Acceptance criteria

- [x] Off by default: a chat has no `DOCKER_HOST`, and SAM installs nothing
- [x] After `machine docker on`, a new chat builds an image, runs Compose with a port, and shares files both ways
- [x] No container can open a chat's home, agent socket or state, or SAM's credentials
- [x] Docker runs without administrator rights, and other users of the Mac cannot use it
- [x] A chat that ends leaves no Compose containers or volumes, and other chats keep theirs
- [x] `machine docker off` and `machine uninstall` remove Docker and all that is in it; its hidden user goes with the uninstall
