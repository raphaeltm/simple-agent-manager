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

## Design under review

1. Use shared SELinux bind labels only on the SAM paths that multiple containers already share. Preserve read-only mounts. Docker's `z` option is for shared content; `Z` is unsuitable for the slot directory shared by two containers.
2. The broker has two labels to consider: the filesystem socket and the kernel listening socket. A filesystem relabel alone cannot fix `connectto`. Evaluate a thread-local socket creation context for only this authenticated listener, restored before releasing its locked OS thread. Do not grant generic containers access to every socket of `unconfined_service_t` or `container_runtime_t`.
3. Keep the slots' MCS categories intact. Verify whether a shared broker socket can use the existing policy without changing those categories. Fail closed on an unreadable or rejected security context.
4. Prove the existing inner rootless Docker works with enforcing SELinux and its two already-required devices. Do not broaden host device policy or assume mounting FUSE/TUN is enough.

These are candidates, not a claim that policy behavior has been verified. A security design review precedes implementation.

## Verification depth

Level 2 for the listener's bounded thread-local state changes. No lifecycle or remote-authority protocol changes are planned. The kernel's SELinux access decisions require live tests; a model of them would not validate real policy.

| State/event | Required outcome |
| --- | --- |
| SELinux absent | Existing listener and container arguments remain effective; no label writes |
| Enabled, context read fails | No listener or container starts with unknown confinement |
| Socket context changed, listen succeeds | Restore prior context before another goroutine can use the thread |
| Socket context changed, listen fails | Restore context, return the original failure |
| Restoring context fails | Close the listener; do not return the contaminated thread to general use |
| Concurrent unrelated socket creation | It never inherits the broker's temporary context |
| Read-only shared mount | Still read-only after labeling |
| Workspace-created link to outside SAM | Outside target's label and contents stay unchanged |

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
