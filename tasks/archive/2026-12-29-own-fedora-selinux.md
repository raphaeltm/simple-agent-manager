# Own Fedora machines with SELinux enforcing

## Closed on 1 January 2027

Merged as #3363 (https://github.com/raphaeltm/simple-agent-manager/pull/3363), with its follow-up #3412 (https://github.com/raphaeltm/simple-agent-manager/pull/3412).
Boxes still open below were not ticked in this file; the evidence is in the pull requests.
The owner confirmed closing it.

## Problem and scope

A real Fedora 44 own machine using distribution Moby and default enforcing SELinux cannot start a chat. Docker reports `name=selinux`. SAM's ordinary bind mounts retain `usr_t`; the confined shared-agent installer cannot write its SAM directories, and a slot cannot write its state. The slot exits before its nested Docker starts, so the subsequent missing network namespace is a consequence.

This blocks the chat-survival acceptance of Docker updater PR #3333. Its real signed update succeeded from Docker 29.3.0 to 29.10.2; only the three allowed Docker RPMs changed. A real unsigned request was refused with an unchanged RPM list. The [partial staging recording](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB07QCG6DZ3QRWBCFE1Z0DKH) states the remaining blocker. All test resources were removed the same turn.

The coordinator requested this as a separate prerequisite. Do not change the updater, its lifecycle or its API here.

## Preflight

- Classification: security-sensitive, cross-component, infrastructure, business logic and documentation.
- Existing boundary: on an own machine the workspace's unprivileged containers protect the person's host. Keep capabilities, users, `no-new-privileges`, private networks, metadata block, secret protection and broker authorization.
- Detect the Docker daemon's actual security options, rather than a distribution name. Preserve behavior when SELinux is absent, including Ubuntu and macOS.
- Never disable SELinux, make a domain permissive, disable container labeling, or broaden generic container access to privileged host process domains.
- Relabel only SAM-owned mount sources. Do not follow workspace-controlled links into a person's home, repository or other host files.
- No schema or API migration is needed.

## Reviewed prototype design

1. Use shared SELinux bind labels only on the SAM paths that multiple containers already share. Preserve read-only mounts. Docker's `z` option is for shared content; `Z` is unsuitable for the slot directory shared by two containers.
2. The broker has two labels to consider: the filesystem socket and the kernel listening socket. A filesystem relabel alone cannot fix `connectto`. Evaluate a thread-local socket creation context for only this authenticated listener, restored before releasing its locked OS thread. Do not grant generic containers access to every socket of `unconfined_service_t` or `container_runtime_t`.
3. Keep the slots' MCS categories intact. Verify whether a shared broker socket can use the existing policy without changing those categories. Fail closed on an unreadable or rejected security context.
4. Prove the existing inner rootless Docker works with enforcing SELinux and its two already-required devices. Do not broaden host device policy or assume mounting FUSE/TUN is enough.

The security design review accepted the initial prototype. A live run then established that different process types prevent the workspace connecting to its Docker helper. The revised bounded prototype below keeps the standard Open Containers SELinux library and installed policy, with no global policy changes. It remains unverified until the full live acceptance passes.

## Verification depth

Level 2 for the listener's bounded thread-local state changes. No lifecycle or remote-authority protocol changes are planned. The kernel's SELinux access decisions require live tests; a model of them would not validate real policy.

| State/event                             | Required outcome                                                            |
| --------------------------------------- | --------------------------------------------------------------------------- |
| SELinux absent                          | Existing listener and container arguments remain effective; no label writes |
| Enabled, context read fails             | No listener or container starts with unknown confinement                    |
| Socket context changed, listen succeeds | Restore prior context before another goroutine can use the thread           |
| Socket context changed, listen fails    | Restore context, return the original failure                                |
| Restoring context fails                 | Close the listener; do not return the contaminated thread to general use    |
| Concurrent unrelated socket creation    | It never inherits the broker's temporary context                            |
| Read-only shared mount                  | Still read-only after labeling                                              |
| Workspace-created link to outside SAM   | Outside target's label and contents stay unchanged                          |

## Acceptance

Candidate `52a14e48` passed a real staging chat on the explicitly selected Fedora 44 own machine, image building and Compose up with its published page. Its whole host test still failed: the usage assertion measured 7.258 seconds of CPU between the pre-allocation idle sample and the busy sample, above the unchanged six-second limit. Allocation overhead is a hypothesis, not a measured cause. The next candidate samples CPU again after allocation readiness and logs idle-to-ready and ready-to-busy separately; memory still uses the idle baseline. All CPU, memory and release thresholds remain unchanged. `TestRealDockerPrivilegedSysfsLimitValidator` now matches CI's actual `-run RealDocker` selection. Both recordings were saved before browser closure. The temporary workspace, machine and project were deleted and returned 404; the original browser cookie was revoked and verified absent; the only rented server was deleted with zero task-labelled instances remaining, and staging was released before the same-day deadline. Final-head Fedora acceptance, annotated Library evidence and the remaining review/CI gates are still pending. No further rental is authorized until the parent confirms it after informing the owner.

Owner decision `ask:01MB1WPDMPDCZMAPMADSJJ7G64` (2026-12-29): "Ship it with this limit" originally covered the known temporary failure of `--privileged` nested containers on enforcing SELinux. The subsequent Ubuntu 26.04 CI run on `c1250a744` (SELinux false) measured Docker exit 125 with the same precise sysfs mount EPERM. The limit therefore also exists without SELinux; non-SELinux `innerArgs` is unchanged from main. The parent reported informing the owner and authorized correcting the Linux-wide wording on 2026-12-30. Debian has not been tested; the same inherited read-only sysfs is a suspected cause there, not a measured result.

This changes no runtime behavior. The exact-refusal check runs on every Linux host, for both slots before and after recreation, and requires the strict created/not-running/zero-PID state and matching sysfs error. The separate host-write control uses an ordinary container everywhere and still requires its process to start, read successfully, refuse the write and leave the host value unchanged. Ordinary Docker, an image build, Compose with a published port, a responding real chat and all host/neighbor protections remain release gates. Track proper privileged support in idea `01MB1WQEHSY8DG1F9T2EW3V88P`, referenced beside the runtime comment and temporary live check. Do not add a patched engine, runtime adapter, broader host bind, capability or policy change. The parent must read the final head's limit check and guide before merge. Final-head review and full CI including Ubuntu must pass before the parent authorizes the last bounded Fedora rental; then require the full host suite, real chat and annotated video without another source push.

The first combined Compose fixture was invalid: it selected plain Alpine and tried to execute `httpd`, which that image does not contain. The original fixture discarded Compose's stderr. An independent Docker control on the same disposable Fedora host printed its process-start marker, then returned exit 127 with `sh: line 0: httpd: not found` for the same command. This is a missing fixture executable, not an observed SELinux permission denial. The corrected fixture builds from nginx:alpine, writes a known index page, starts nginx through Compose and requires that page from its published port. An ordinary-only diagnostic using unchanged runtime candidate `4552bf9e` passed that combined check, image builds, the ordinary host/neighbor/cgroup checks and lifecycle recreation; this is partial runtime evidence, not final-head or real-chat acceptance.

- [ ] Security design review resolved; implementation is the smallest complete fix.
- [ ] Behavioral tests cover enabled/absent SELinux and each failure path; surgical guard mutations fail their tests.
- [ ] Existing host isolation and broker authorization tests remain green.
- [ ] Live enforcing Fedora: shared agents install, a real chat responds, ordinary nested Docker, image builds and Compose with a published port work; host/neighbor/metadata protections still hold. The tracked privileged-start limitation is narrowly verified, rather than counted as running-container isolation.
- [ ] Live non-SELinux control preserves behavior; macOS build/tests remain green.
- [ ] Annotated staging MP4, downloaded-copy review, security and Go review, CI and best-effort CodeRabbit.
- [ ] One small rented test VM at a time, only during the reserved staging turn, at most two hours, deleted and absence confirmed the same turn.
- [ ] Merge this prerequisite before repeating the updater's full chat/update/chat acceptance on current main.

## Primary references

- [Docker bind labels](https://docs.docker.com/engine/storage/bind-mounts/#configure-the-selinux-label)
- [SELinux socket creation context](https://man7.org/linux/man-pages/man3/setsockcreatecon.3.html)
- [Container SELinux policy](https://github.com/containers/container-selinux/blob/main/container.te)
- [CRIU's scoped socket label implementation](https://github.com/checkpoint-restore/criu/commit/8eb4309)

## Local validation of the prototype

- Focused behavioral/race tests and Go vet pass. The Darwin arm64 machine test binary cross-compiles.
- The complete machine package passed in 48.196 seconds after the test refactor; focused tagged race tests passed in 1.158 seconds. Go vet and the Darwin arm64 test build passed.
- Nine guards were surgically removed, one at a time: unknown daemon answer refusal, shared labels, required private categories, category bounds, forwarding the pair level, socket context set, prior-context restoration, OS-thread isolation and failure-thread retirement. Each targeted behavioral test failed; each source was restored. The restored race run passed in 1.138 seconds.
- A test initially assumed a retired OS thread must disappear from `/proc`. A focused race run exposed that wrong proxy: Go may park its initial thread. The corrected test directly checks that unrelated work never runs on the contaminated thread; 20 race repetitions passed. No runtime-label guard was weakened.
- `TestSELinuxStartInspectsBeforeStartingInnerDocker` reaches `Start` through fake external executables and verifies inspection precedes inner creation, exact level forwarding, read/validation refusal, and the non-SELinux control.
- The real-Docker test now checks the unchanged label/content of an outside-tree symlink sentinel, distinct workspace MCS pairs, and preserved nested Docker volume data after actual workspace recreation. These are compiled but still require execution on enforcing Fedora.
- The extracted listener setup also closes its descriptor on filesystem permission failure, with a real Unix listener regression.

## Remaining live uncertainty

The installed distribution policy must allow the broker socket and nested Docker's FUSE/TUN use without changing host booleans or disabling labels. If it refuses either, retain the refusal and investigate the exact denial before choosing a scoped fix. Do not mark the prototype ready or merge without that proof.

## Enforcing-host proof command

Run the real integration with `SAM_TEST_SELINUX=enforcing`; it refuses a daemon without SELinux and a host that is not enforcing before allocating its test layout. Run the separate Ubuntu control with `SAM_TEST_SELINUX=absent`. An unset flag preserves the existing generic integration behavior and is not evidence of enforcing-policy success.

The outside sentinel now checks both the directory and its child file labels, so relabeling only a link's directory target cannot pass. Socket-transition failures assert `errors.Is` for the originating failure. Adding an unlock to the restoration-failure branch is a separate mutation from deleting the initial thread lock.

## Review refinements

Security, Go, test, constitution and documentation source reviews passed. The test refactor preserves scenarios and checks the actual launcher retained the required SELinux mode. Live integration refuses registered machines, runs before enrollment, and uses a fresh bounded cleanup context even if the work context expires. Installed-policy and full acceptance reviews remain pending.

## Integration with restricted Mac broker access

Integrated main at `4537e8e78`, including the merged permission fix. Listener entry points now carry the context and layout required by `accountLauncher.openBroker`; Darwin uses that restricted ACL path and Linux keeps its existing mode and slot ownership. The SELinux launcher hook and setup-error listener cleanup are retained. The real-Docker fixture uses the same combined entry point. Go and security reviewers passed the resolution against both parents; focused tagged race tests passed (2.788s), Go vet passed, and the Darwin arm64 test build passed. Full package and enforcing-host validation remain separate gates.

## Rootless proc-mount policy refinement

An enforcing Fedora 44 run starts both workspace agents but refuses a nested workload's proc mount. The actual helper and daemon have no masked proc paths; the nested daemon has no SELinux option and the failed workload has empty SELinux labels. Installed `container-selinux` 2.251.0 permits ordinary `container_t` to remount proc, while `container_userns_t` permits mounting it. The latter remains MCS-constrained and nonpermissive.

Security review approved a bounded prototype using that fixed type only for the SELinux inner helper, without changing capabilities, devices, mounts or networks and without a broader fallback. A complete installed-policy comparison expanded target attributes and retained conditional permissions. The types have no effective extended-ioctl rules; their 13 transition rules match after normalization. The additional non-self permissions concern proc/sysfs/devpts mounts, cgroup remount, limited devpts access, sysctl mountpoints and tmpfs relabel-from. Additional MAC capability permissions do not grant kernel capabilities: safety independently requires UID 1000, zero initial effective/permitted/inherited/ambient capabilities and the unchanged SETUID/GID bounding set, with the daemon's broader capabilities confined to its mapped child user namespace.

The Start-path and mount-boundary tests fail without forwarding the fixed helper type. The live fixture now asserts actual workspace/helper types, matching private categories, initial kernel credential sets and UID mappings. Symmetric disposable-file controls deliberately expose identically owned and permissioned files at two private levels: each reader must read its own control and receive `EACCES` for the other. Missing files and namespace invisibility cannot pass this control. Full enforcing-host execution, non-SELinux control, actual staging chat and final security approval remain mandatory before merge.

## Paired-domain refinement after the live socket refusal

The unmodified helper-only prototype started both agents and passed actual helper credentials, mapped daemon namespaces and both symmetric file-category controls. The workspace's Docker request then received permission denied on its Unix socket. The installed policy has no `container_t` to `container_userns_t` stream-socket `connectto` allowance; switching only to the engine domain would have the same problem. This is a functional failure, not accepted evidence of a working chat. The sole rented server was deleted and its absence verified before releasing staging.

The coordinator authorized pursuing the same confined domain for both paired containers in this prerequisite. Security design review accepts only this bounded prototype:

- Both containers select fixed `container_userns_t`; Docker still allocates a private random MCS pair to each workspace, validated and forwarded only to its own helper.
- The broker's kernel listening socket alone selects the same type at `s0`. Its filesystem permissions, per-slot authorization and existing OS-thread restoration/retirement protocol stay intact. Other host sockets and the host process context do not change.
- A SELinux daemon must report exactly one seccomp option, `name=seccomp,profile=builtin`. Missing, unknown, custom, unconfined, duplicate and conflicting options are refusals. Each `Start` rechecks the profile and SELinux mode before removing or creating any Docker resources; a changed mode refuses and asks for a service restart.
- The workspace inherits that built-in filter, UID 1000, no-new-privileges and zero capabilities, with no extra devices or AppArmor/system-path/seccomp overrides. The helper retains its existing device and capability bounds. Zero host capabilities alone are insufficient: joining or creating a user namespace can provide namespaced capabilities. The built-in profile also restricts `setns`; a filter-presence bit alone is not proof of its profile identity.
- The newly relevant combination is the confined user-namespace type with the workspace's broker and read-only shared mounts. Require actual broker authorization refusals after successful connection, read-only write refusals and the complete host/peer/secret/network/lifecycle proof. Do not infer safety solely from the policy tuple count or from the word rootless.

Preflight remains level 2 for the unchanged socket-context transitions. The revised container type and admission predicate are local level-1 decisions, covered at the real `Start` trigger and by enabled/absent controls. No new remote-authority protocol, persistence format or interleaving is introduced.

The new live fixture observes actual workspace kernel labels, UID, all five capability sets, seccomp mode, no-new-privileges and private PID namespaces. One static test-only binary runs identical clone/unshare/proc-mount controls in the actual helper and workspace: helper positives must succeed, workspace refusals must report actual `EPERM`; missing tools or a globally disabled user-namespace facility cannot pass. A direct workspace proc mount must also be refused. Broker tests observe its kernel peer label, accept an externally injected own-slot credential, and refuse that credential for a peer and a wrong credential for the own slot. Only status codes and public labels leave the fixture. The original symmetric MCS file controls remain separate evidence.

These new live controls are implemented but have not run on Fedora yet. No `setns` syscall control is claimed: a useful one would require a valid controlled target namespace rather than an invalid descriptor or own-namespace reentry. The exact built-in profile requirement preserves its documented `setns` restriction. Full enforcing-host, actual staging chat, non-SELinux, final review, CI and annotated video gates remain pending.

Pinned [Fedora policy v44.13 MCS constraints](https://github.com/fedora-selinux/selinux-policy/blob/v44.13/policy/mcs) have no private-process-category constraint on stream-socket `connectto`. Its [class macro](https://github.com/fedora-selinux/selinux-policy/blob/v44.13/policy/support/obj_perm_sets.spt) includes socket files in target-low inode inheritance, so a shared `s0` directory can produce shared socket inodes. An initial proposed synthetic peer-socket `EACCES` assertion incorrectly borrowed an upstream-policy guarantee and was removed before live testing. No private stream-socket MAC guarantee is claimed.

The actual peer socket/file boundary is the workspace's mount namespace. Symmetric controls first verify that the host's peer socket really exists and that each real workspace can ping its own Docker and read its own canary. They then require that the verified peer host paths are absent (`ENOENT`) inside the workspace. This is explicitly namespace evidence, separate from the deliberately visible file-MCS controls. A separate disposable file in an existing shared read-only source belongs to UID 1000 with owner-write permission and the shared file label. Both workspaces must read it, receive actual `EROFS` on writes, and leave its host contents unchanged; a root-owned-directory refusal or generic write failure cannot pass. All these live controls remain unrun on Fedora.

Sources checked for the guard: [Docker seccomp](https://docs.docker.com/engine/security/seccomp/), Moby's [`fillSecurityOptions`](https://github.com/moby/moby/blob/master/daemon/info.go) and [default profile configuration](https://github.com/moby/moby/blob/master/daemon/config/config_linux.go). The daemon reports its configured profile identity, rather than only whether some seccomp filter exists.

Local refinement validation: the full machine package passes (62.633s), restored tagged race tests pass (1.426s), Go vet passes, the static probe compiles, and independent Go review passes Linux tagged compilation and Darwin arm64 tagged cross-compilation. Eight surgical mutations each produce the intended behavioral test failure: removing built-in-profile refusal, accepting duplicate profile entries, removing fresh Start admission, removing the workspace's fixed type, removing the broker's fixed type, adding an unconfined workspace filter, removing no-new-privileges and removing the workspace capability drop. Every source was restored and verified before the passing race run. These are local results, not a substitute for the pending host and chat proof.

The first enforcing Fedora 44 run of `6e4d593c3` started both workspace pairs and passed the first workspace's clone, unshare and proc-mount refusals with successful helper controls. It then exposed a broker-fixture error: Python rejects the requested 4096-byte `getsockopt` buffer before making the syscall. A separate diagnostic copy identified the peer-label operation, and a local socket-pair control reproduced `getsockopt buflen out of range`; a 1024-byte buffer succeeds. The fixture now uses Python's supported limit. Runtime permissions and authorization assertions are unchanged. The full enforcing-host suite and actual chat remain pending on the corrected candidate, now integrated with main `cacd61931`.

A second fixture correction distinguishes the listening socket from an accepted stream endpoint. The actual host kernel is Linux 7.3.10. Its [connection hook](https://github.com/gregkh/linux/blob/v7.3.10/security/selinux/hooks.c#L5208) copies the client's MLS range into the accepted endpoint while preserving the listener's identity; `SO_PEERSEC` exposes that endpoint. The fixture now requires the connected peer's exact workspace categories and separately reads the pinned listener descriptor's sockfs inode before clients and during cleanup, requiring `container_userns_t:s0` both times. Descriptor and `/proc/self/fd` xattr reads returned identical labels on Fedora. Authorization remains exactly `200 401 401`. Go and security reviews pass; tagged race and Darwin arm64 compilation pass. A diagnostic run passes all new confinement controls, then fails a later nested Docker launch. This is partial evidence; the full candidate and actual chat remain unverified.

## Nested cgroup mount refinement

The next actual Fedora denial is nested runc mounting a new cgroup filesystem (`container_userns_t` to `cgroup_t`, filesystem `mount`). The SELinux path in `containerLauncher.innerArgs` now explicitly gives the outer rootless helper a private cgroup namespace and sets its own dockerd's [documented default](https://docs.docker.com/reference/cli/dockerd/) to `host`. Here that daemon's host is the helper's private namespace, not the machine. Nested runc reuses the helper's existing read-only subtree. No owner policy, labels, capabilities, devices or host mounts are added or changed. Non-SELinux arguments remain unchanged.

An offline diagnostic on the same disposable enforcing Fedora fixture got nested Docker and lifecycle checks past the mount denial. It then exposed a premature usage assertion: Perl was still sleeping at elapsed eleven seconds when fixed sleeps declared it ended. `measuresUsage` now observes allocation readiness, successful exit and reaping, then boundedly checks the original memory-release threshold. The busy memory (280–700 MiB), CPU (2–6 seconds) and release (at least 250 MiB) limits are unchanged. The diagnostic suite passes with these barriers; this does not establish acceptance of the final candidate.

`TestSELinuxNestedDockerReusesOnlyItsPrivateHelperCgroup` checks both flag positions across the helper image boundary, uniqueness, and absence without SELinux. Independently removing either flag makes its intended assertion fail; restoring both passes. The live `checkCgroupConfinement` reaches ordinary containers through the actual workspace's Docker defaults. It checks host/helper/daemon/nested namespace identities, exact mounted backing device and inode, read-only cgroup2 mounts, host-positive own/peer/outside markers, owner-write DAC positives, independent same-inode `EROFS` mount checks, nested write refusals, exact `EPERM` remounts, and unchanged host controls. It runs for both slots initially and after actual container recreation. The original proposed privileged tmpfs mount/remount positives were not reached: privileged children fail during sysfs setup. The separately named Linux-wide check verifies that precise unstarted state; it makes no running-privileged-container isolation claim. The ordinary nested host-control process must start, read the host control and refuse a write on every Linux host. All new cgroups and ownership changes are confined to disposable test controls. Final candidate execution, real staging chat, final review and annotated video remain pending.

The first whole candidate with the new cgroup controls fails at the ordinary nested write: its actual errno is `EACCES`, not `EROFS`. The installed SELinux policy independently allows reads and denies writes for the observed helper context and cgroup-file type. A separate diagnostic proves the same control inode can be write-opened through its host path while opening through the nested mount returns exactly `EROFS`. No policy or boolean changes were made.

The corrected `pinLiveCgroupWriteMount` retains the actual nested process's proc-directory descriptor, verifies process and namespace identity, and checks the exact control inode and both host/projected write-open outcomes before and after the nested probe. The nested write permits only `EACCES` or `EROFS` and reports a denial, rather than incorrectly claiming nested `EROFS`. All existing namespace, DAC/read, host-sentinel, tmpfs positive and exact remount-refusal controls remain required. Go and security source reviews pass; the complete revised candidate remains unrun on enforcing Fedora. Three introduced scanner findings were addressed by extracting the argument assertion and per-slot fixture state/resolution, without suppressions or behavioral changes. The disposable host was deleted and its absence verified before its cleanup deadline; actual staging chat and final annotated video remain pending.
