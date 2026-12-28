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
