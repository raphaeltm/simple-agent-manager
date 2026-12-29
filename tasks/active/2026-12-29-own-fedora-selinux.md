# Own Fedora machines with SELinux enforcing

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

The security design review accepted this prototype. It is not a claim that the installed Fedora policy or devices have passed live verification. The standard Open Containers SELinux library derives labels from the installed policy. The rootless Docker helper alone selects the installed confined `container_userns_t` type, keeping its slot's validated random MCS level and existing kernel capability bounds. The shared broker uses level `s0`; workspace processes keep their default type and private categories. No global policy is changed.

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

- [ ] Security design review resolved; implementation is the smallest complete fix.
- [ ] Behavioral tests cover enabled/absent SELinux and each failure path; surgical guard mutations fail their tests.
- [ ] Existing host isolation and broker authorization tests remain green.
- [ ] Live enforcing Fedora: shared agents install, a real chat responds, nested Docker works and host/neighbor/metadata protections still hold.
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
