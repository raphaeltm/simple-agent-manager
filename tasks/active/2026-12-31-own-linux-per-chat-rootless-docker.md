# Own Linux machines: a Docker and user ids of its own for each chat (off by default)

SAM task 01MB5HAXE4S0750YBC10RDQG7F. On a person's own Linux machine it should be hard for an agent to
get out of its container, while agents can easily use Docker, Compose and the repository's dev container.
`--privileged` is fine as long as it stays isolated. Off by default; the machine's owner switches it on.

Related: rented machines' rootless Docker (`internal/rootlessdocker`, `vmWorkspaces.rootlessDocker`, PR #3338).
Test details are in the project Library (`/experiments/per-chat-rootless/`), not in this public repository.

## Research

- `containerLauncher` (`packages/vm-agent/internal/machine/container.go`) runs a chat in two containers of the
  machine's own Docker: the workspace (user 1000, no capabilities) and a Docker for the chat's containers.
  All chats share user id 1000 and the same id range, and `--privileged` containers cannot start.
- `handOver` (`server.go`) forces the lightweight image, so the repository's dev container is never built.
- `/etc/subuid` and `/etc/subgid` may hold ranges of the owner's other programs; a new range must avoid them.
- systemd accepts only ids that have an account in `User=`. RootlessKit needs `/etc/subuid` entries by name.
- A chat may sleep, wake, move folders (`keeping.go`) and outlive a change of the setting.
- The rented-machine code sets up one Docker for a whole machine through a user session with lingering, and
  replaces the root daemon. An own machine needs one per chat next to the owner's daemon, so its setup script
  cannot be used. Shared are the approach (RootlessKit, slirp4netns, metadata refused per user) and the pinned image.

## Design

- **Ids.** `machine chat-docker on` reserves 1024 blocks of 65,536 ids once, under the account `sam-chats`. A chat
  gets a free block; the owner of its folder says which. No other record exists that could disagree with it.
  Id n in the chat's containers is first+n on the machine; the agent runs as first+1000.
- **The chat's Docker** is a transient systemd service that runs as the first id. Its root directory is the pinned
  Docker image's files, with the chat's folder at the same path as in the workspace, in the network of the workspace.
- **The agent stays in a container of the machine's Docker.** The task's text puts the chat's container into the
  chat's own Docker. The agent's process in it holds the workspace's secret and its callback token, and whoever
  controls a Docker controls every container in it. So the agent stays where the chat's Docker cannot
  reach it, and shares ids, files, network and socket with it. Rented machines keep their agent outside too.
- **Existing chats** keep what they began with, in both directions.
- **Fail closed.** Switching on checks the machine, names all that is missing, and makes a real trial. A chat with ids
  of its own never starts without its own Docker.
- **SELinux.** The service enters `spc_t`, because the policy has no narrower type that may set up users and mounts.
  The ids and the view of the machine hold it there. Stated in the owner guide and for the reviewers.

## Checklist

- [x] Ids: reserve, claim, account per running chat, release (`chat_docker.go`)
- [x] Service: programs from the pinned image, start, stop, remove, use (`chat_docker_engine.go`)
- [x] Daemon and port proxy inside it (`internal/chatengine`)
- [x] Broker socket for these chats (`run.go`, `layout.go`)
- [x] Switch `machine chat-docker on|off|status`, checks and trial (`chat_docker_switch.go`); uninstall
- [x] Unit tests; live test with the real launcher (`TestChatDockerOnRealMachine`)
- [x] Live test of the unchanged mode (`TestContainersOnRealDocker`) on both systems
- [x] Owner guide and security page
- [ ] A registered machine: switch on, a real chat, sleep and wake, restart of the machine, switch off, uninstall
- [ ] Reviews, and an independent security review by another model
- [ ] Follow-up: the repository's dev container as the chat's place, a separate setting (idea 01MB5AM7GC75JRX08X7K6M2S3M)

## Acceptance criteria

- [x] Machines and chats without the setting behave as before (`TestContainersOnRealDocker`, unit tests)
- [x] The owner's containers, images, volumes and files are untouched, and what a chat starts is not in the owner's Docker
- [x] A chat cannot reach another chat's files, sockets, containers or processes, or its agent's secret (`checkChatsApart`)
- [x] The metadata service is unreachable from a chat and from every container of it
- [x] Deleting a chat ends its processes, also detached ones, and removes files, account and service (`checkNothingLeft`)
- [x] Missing requirements are named, all at once, and nothing is changed
- [x] `--privileged`, Docker in Docker, Compose, Testcontainers' socket path, memory and processor limits work
- [x] A dev container started by the agent works, also one that needs `--privileged`
- [ ] The above on a registered machine with a real chat

## What this does not do

- `handOver` still forces the lightweight image: SAM does not build the repository's dev container as the chat's place.
- Not covered by any test here: unknown flaws of the kernel or the container runtimes, side channels, a chat that uses up the disk.
