# Dnf5 transaction fixtures

Captured on 2026-12-28 from an isolated `fedora:43` container with dnf5 5.2.18.0.
These are the package transaction tables, not journal or account logs. No machine addresses,
credentials, owner details or private repository names are included.

The container installed Fedora's Moby 28.4.0 package from the release repository. Running
`dnf5 --assumeno --setopt=color=never --setopt=install_weak_deps=False
--setopt=allow_downgrade=False upgrade moby-engine docker-cli moby-filesystem containerd runc`
produced `dnf5-fedora43-other-packages.txt`: six unrelated dependencies prevent this update.

After installing those dependencies separately in the disposable fixture container, the same
read-only command produced `dnf5-fedora43-upgrade.txt`. The engine update is then confined to
Docker's packages. These setup operations are not part of SAM's updater.

`dnf5-fedora45-docker-ce-upgrade.txt` was captured from dnf5 5.4.6.0 in a separate disposable
Fedora 45 container. Its fixture owner configured Docker's official Fedora repository and installed
Docker CE/CLI 29.10.0 plus the current containerd.io, buildx and compose plugins. The read-only
upgrade of that fixed installed package list proposes CE/CLI 29.10.2, including their RPM epochs.
