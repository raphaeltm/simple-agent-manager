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

`dnf5-fedora43-versionlocks.txt` was captured on 2026-12-30 from the real `dnf5 versionlock list`
in Fedora 43, dnf5 5.2.18.0, image digest
`sha256:f01112b9a1f1d0504ad962d9adfa401425033f8ab067e0a821904ebdde5b8ca5`.
The disposable container received a controlled version-1.0 TOML file with an exact `moby-engine`
EVR rule and a `docker-*` architecture rule. The fixture is the native human listing, not that
TOML file. The comment contains only the fixture label. No server, account, repository URL,
credential or owner setting is included. Native listing and transactions share dnf5's configuration
resolver. SAM conservatively refuses any matching Docker rule rather than interpreting RPM condition
comparisons; unsupported glob syntax or listing formats fail closed.
