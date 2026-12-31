# Own Mac: each chat's agent serves on a socket in the chat's folder

PR #3394. Part of task 01MAYEXBFEZGFWHHN99M8QQCBD (a chat's coding agent reaches SAM through a
local address).

## Goal

On an own Mac, each chat's workspace agent listens on a Unix socket in the chat's run folder,
reachable only by the chat's account, and the chat's git credential helper reaches its agent there.
Rented VMs, own Linux machines and Instant containers keep their loopback port.

## Research

- The machine service starts each chat's agent through `Prepare` (`internal/machine/accounts.go`),
  so setting `VM_AGENT_SOCKET` there moves every chat, including one created on an earlier build,
  at its next start.
- The agent's main listener is chosen in `listenMain` (`internal/server/tunnel_ingress.go`).
- The standalone git helper (`internal/server/standalone_git.go`) used to derive its address from
  `VM_AGENT_PORT` at run time. It is now written with the agent's address when the agent installs it.
- The git exchange (`internal/server/git_credential.go`) accepts local requests only; requests
  arriving on the socket must count as local, relayed requests must not.
- A chat started by an earlier build keeps its TCP listener until its next start; the packet filter
  (`filterRules`, `internal/machine/accounts_sam_tools.go`) limits its agent and broker ports to the
  chat's own account meanwhile.

## Implementation Checklist

- [x] `VM_AGENT_SOCKET` config, absolute path validated (`internal/config`)
- [x] Socket listener, mode 0600, peer must be the agent's own account (`local_socket.go`,
      `internal/peercred`)
- [x] `Prepare` sets `VM_AGENT_SOCKET` on every chat start
- [x] Helper written with its agent's address at install: socket, else `127.0.0.1:<port>`; no
      default port, no `VM_AGENT_PORT` read
- [x] Socket requests count as local for the git exchange; relayed requests still refused
- [x] A helper with a socket ignores `SAM_GIT_CREDENTIAL_ENDPOINT`; an older helper is removed when
      the new one cannot be written
- [x] Packet filter: only the chat's account may accept or open connections on its agent and broker
      ports
- [x] Docs: `architecture/security.md`, Workspace Git credential exchange
- [x] Test: the helper of an agent without a socket reaches the port the agent was configured with,
      through `git credential fill` (validator HIGH)
- [x] Test: the helper an agent with a socket installs reaches its socket, through
      `git credential fill`

## Deployment and Verification

- [x] Deployed to the staging2 Mac on the combined tree with main (job finished 14:57:45Z)
- [x] Live: socket and run folder modes and owner, no agent TCP port, another chat's account
      refused, helper uses the socket with no TCP fallback (tester, 15:05–15:08Z)
- [ ] Live: a git operation started by the agent itself, recorded from a chat. Open: every agent
      turn on staging2 returned an AI-credit error (402) from 15:22Z. In its place, the tester ran
      `git credential fill` through the chat's own helper as a fresh chat's account (password
      returned, value never shown) and `git fetch --dry-run` authenticated (15:44:10Z); the helper
      run is the same program and socket the agent's git would call. Merge needs a working agent
      turn or an explicit decision by Raphaël.
- [x] Live: broker port refusal probe. From a sibling chat's account the owner's broker port, which
      has a listener, gave no connection (dropped after about 2 s), as did the owner's agent port;
      as the owner, its own broker port connected and its socket answered `/health` (tester,
      reported 15:38Z). A drop rather than an immediate refusal shows the packet filter at work.
- Tested build: the staging2 Mac ran agent build b91a0d17ab16, built from the tree of 19a1f23fd
  (this branch at 88990ca4e merged with main). d11fd7c28 and later add only tests and Markdown.

## Acceptance Criteria

- [x] A Mac chat's agent has no TCP listener and its socket is reachable only by the chat's account
      (`TestAgentSocketClosesCallersThatAreNotTheChatsUser`, tester lines 1–3)
- [x] The helper a Mac chat's agent installs reaches its own agent and nothing holding its old port
      (`TestMacChatGitHelperNeverSendsItsBearerToWhoeverHoldsTheAgentPort`,
      `TestTheHelperTheAgentInstallsAtStartReachesItsSocket`, tester line 4)
- [x] An agent without a socket keeps working through its port
      (`TestTheHelperAnAgentWithoutASocketInstallsReachesItsPort`)
- [x] Relayed requests are not trusted as local (`TestAgentSocketDoesNotTrustRelayedRequests`)
- [ ] Recorded live run on staging2. Recorded: a prompt reaching a socket chat's agent and its reply
      (an AI-credit error) returning to the page, plus the tester's reported results for the socket,
      the helper exchange and the refusals. Open part: an agent-initiated git operation (see above).
