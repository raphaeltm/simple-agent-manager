# An own machine with Debian 12 user space on a kernel that restricts user namespaces cannot start the agent

Found while preparing the staging proof for PR #3322 (`tasks/archive/2026-12-27-own-linux-machine-mcp-token-renewal.md`).

## Problem

On Linux the machine agent loads an AppArmor profile for the inner Docker when the kernel restricts unprivileged
user namespaces (`/proc/sys/kernel/apparmor_restrict_unprivileged_userns` is `1`, as on Ubuntu 23.10 and later)
(`loadInnerProfile` in `packages/vm-agent/internal/machine/container.go`). The profile starts with `abi <abi/4.0>,`.
Debian 12's `apparmor_parser` is version 3.0 and ships no `abi/4.0` file, so it refuses the profile
(`Could not open 'abi/4.0'`), `newContainerLauncher` fails, and the agent does not start.

A plain Debian 12 machine is not affected: its kernel has no such setting, so the agent uses `unconfined` and needs
no parser. The combination arises when Debian 12 user space runs on a kernel that has the setting, such as a Debian 12
system container on an Ubuntu host.

This was observed only by running Debian 12's parser on the profile inside a container on such a kernel, not on a
person's machine.

## Acceptance Criteria

- [ ] Decide whether this combination is supported; if it is not, the installer says so clearly before enrolling
- [ ] If it is supported, the profile loads with the parser the machine has (for example an older `abi` when the
      parser lacks 4.0), with a test for each parser version
- [ ] The own-machines guide states the supported combinations
