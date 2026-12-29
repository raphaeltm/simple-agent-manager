#!/bin/bash
# Prepares a rented VM to run workspace containers on a Docker daemon owned by an
# ordinary VM user (rootless Docker). Embedded in the VM agent and run as root by
# provisioning on every agent start, so every step is idempotent.
#
# Usage: setup.sh <user> <network-driver: pasta|slirp4netns> <workload-slice> \
#                 <docker-version> <containerd-version>
set -euo pipefail

user="$1"
net="$2"
slice="$3"
docker_version="$4"
containerd_version="$5"

# Docker's official apt signing key fingerprint. The key is fetched over TLS, but TLS
# only proves we reached download.docker.com; checking the downloaded key against this
# fingerprint proves it is the key we expect before any package is trusted. Bump this
# only together with a deliberate, verified key rotation by Docker.
docker_key_fingerprint="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"

export DEBIAN_FRONTEND=noninteractive

log() { echo "sam-rootless: $*"; }

# write_if_changed <path> <mode>: writes stdin to path; returns 0 when the content
# changed and 1 when it did not. Callers use it with && or ||, which turns set -e off
# inside it, so every step that can fail exits the script itself: a failed write must
# never leave a truncated unit in place.
write_if_changed() {
  local path="$1" mode="$2" tmp
  tmp="$(mktemp "${path}.XXXXXX")" || exit 6
  if ! cat > "$tmp" || ! chmod "$mode" "$tmp"; then
    rm -f "$tmp"
    echo "could not write ${path}" >&2
    exit 6
  fi
  if [ -f "$path" ] && cmp -s "$tmp" "$path"; then
    rm -f "$tmp"
    return 1
  fi
  mv -f "$tmp" "$path" || { rm -f "$tmp"; echo "could not replace ${path}" >&2; exit 6; }
  return 0
}
# A changed configuration is applied by restarting the user's manager or daemon. The
# need is recorded before the restart and cleared after it, so a run that dies in
# between still restarts on the next run, when the files no longer look changed.
state_dir=/var/lib/sam-rootless
install -d -m 0700 "$state_dir"
manager_changed=0
daemon_changed=0
[ -e "$state_dir/manager-restart-pending" ] && manager_changed=1
[ -e "$state_dir/daemon-restart-pending" ] && daemon_changed=1
mark_manager() { touch "$state_dir/manager-restart-pending"; manager_changed=1; }
mark_daemon() { touch "$state_dir/daemon-restart-pending"; daemon_changed=1; }

# 1. The Docker user, with a subordinate id range for its user namespace.
# The agent created the user before running this script (Prepare in host.go).
uid="$(id -u "$user")"
# useradd normally allocates the range; when it did not, take the next free one so
# no two users' ranges overlap.
next_free_range() {
  awk -F: 'BEGIN { end = 99999 } { if ($2 + $3 - 1 > end) end = $2 + $3 - 1 } END { print end + 1 "-" end + 65536 }' "$1"
}
if ! grep -q "^${user}:" /etc/subuid; then
  usermod --add-subuids "$(next_free_range /etc/subuid)" "$user"
fi
if ! grep -q "^${user}:" /etc/subgid; then
  usermod --add-subgids "$(next_free_range /etc/subgid)" "$user"
fi

# 2. Docker's packages, from Docker's own repository (the same one the docker-ce
#    image uses), plus the user-namespace helpers.
install -d -m 0755 /etc/apt/keyrings
. /etc/os-release
distro="${ID:-ubuntu}"
codename="${VERSION_CODENAME:-${UBUNTU_CODENAME:-noble}}"
# gpg is needed to check the signing key's fingerprint before trusting it.
if ! command -v gpg >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq gnupg
fi
if [ ! -s /etc/apt/keyrings/docker.asc ]; then
  key_tmp="$(mktemp)"
  curl -fsSL --proto =https --tlsv1.2 --retry 3 "https://download.docker.com/linux/${distro}/gpg" -o "$key_tmp"
  # awk reads to the end (no early exit): an early exit closes the pipe, and under
  # pipefail the writer's SIGPIPE (status 141) would fail the whole script.
  got_fpr="$(gpg --show-keys --with-colons --with-fingerprint "$key_tmp" 2>/dev/null | awk -F: '$1 == "fpr" && !seen { print $10; seen = 1 }')"
  if [ "$got_fpr" != "$docker_key_fingerprint" ]; then
    rm -f "$key_tmp"
    echo "Docker apt key fingerprint mismatch: got ${got_fpr:-none}, want ${docker_key_fingerprint}" >&2
    exit 3
  fi
  install -m 0644 "$key_tmp" /etc/apt/keyrings/docker.asc
  rm -f "$key_tmp"
  log "docker apt key verified (fingerprint ${docker_key_fingerprint})"
fi
repo="deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${distro} ${codename} stable"
if ! grep -rqsF "download.docker.com/linux/${distro}" /etc/apt/sources.list.d/; then
  echo "$repo" > /etc/apt/sources.list.d/docker.list
fi

# Docker's packages, pinned to an exact version so an upstream release cannot change or
# break a new node with no SAM change. docker-ce / -cli / -rootless-extras share the
# docker-ce version; containerd.io has its own. The helper packages are not pinned.
docker_pkgs="docker-ce docker-ce-cli docker-ce-rootless-extras"
helper_pkgs="docker-buildx-plugin docker-compose-plugin uidmap dbus-user-session slirp4netns passt iptables"
# dpkg_version_matches <installed> <upstream-pin>: the apt version embeds an epoch and a
# distro/codename suffix (e.g. 5:29.10.2-1~ubuntu.24.04~noble), so match the pin as the
# version between the optional epoch and the Debian revision.
installed_matches() {
  case "$1" in
    "$2"-* | *":$2"-*) return 0 ;;
    *) return 1 ;;
  esac
}
need_install=0
for pkg in $docker_pkgs $helper_pkgs; do
  if [ "$(dpkg-query -W -f='${db:Status-Status}' "$pkg" 2>/dev/null || true)" != installed ]; then
    need_install=1
    break
  fi
done
if [ "$need_install" = 0 ]; then
  have_ce="$(dpkg-query -W -f='${Version}' docker-ce 2>/dev/null || true)"
  have_ctr="$(dpkg-query -W -f='${Version}' containerd.io 2>/dev/null || true)"
  if ! installed_matches "$have_ce" "$docker_version" || ! installed_matches "$have_ctr" "$containerd_version"; then
    need_install=1
  fi
fi
if [ "$need_install" = 1 ]; then
  apt-get update -qq
  # Resolve the exact apt version strings for this codename from the pinned upstream
  # versions. A pin the repo no longer offers resolves empty and fails the node closed,
  # rather than silently installing a different version.
  # The listing is read into a variable first: breaking out of a loop fed by a pipe
  # closes the pipe while apt-cache is still writing, and under pipefail its SIGPIPE
  # (status 141) fails the whole script.
  resolve_apt_version() {
    local pkg="$1" pin="$2" listing v noepoch
    listing="$(apt-cache madison "$pkg" 2>/dev/null || true)"
    while IFS='|' read -r _ v _; do
      v="${v// /}"
      noepoch="${v#*:}"
      case "$noepoch" in
        "$pin"-*)
          echo "$v"
          break
          ;;
        *) ;; # another version of the package: keep looking
      esac
    done <<< "$listing"
  }
  ce_pin="$(resolve_apt_version docker-ce "$docker_version")"
  ctr_pin="$(resolve_apt_version containerd.io "$containerd_version")"
  if [ -z "$ce_pin" ]; then
    echo "docker-ce ${docker_version} is not available in Docker's repository for ${codename}" >&2
    exit 4
  fi
  if [ -z "$ctr_pin" ]; then
    echo "containerd.io ${containerd_version} is not available in Docker's repository for ${codename}" >&2
    exit 4
  fi
  # replaces_installed <installed-ce> <installed-ctr> <ce-pin> <ctr-pin>: true when
  # docker-ce or containerd.io is already installed at a version other than its pin,
  # so the running daemon was started from binaries this install replaces.
  replaces_installed() {
    { [ -n "$1" ] && ! installed_matches "$1" "$3"; } ||
      { [ -n "$2" ] && ! installed_matches "$2" "$4"; }
  }
  # A new pin on a node whose daemon already runs needs a restart: with the unit and
  # its configuration unchanged the daemon block below would only start it, leaving
  # the old binaries running while the version checks pass. The need is recorded before
  # the packages change, so a run that dies during the install still restarts. A fresh
  # node has nothing installed and nothing running, so it is not marked.
  if replaces_installed \
    "$(dpkg-query -W -f='${Version}' docker-ce 2>/dev/null || true)" \
    "$(dpkg-query -W -f='${Version}' containerd.io 2>/dev/null || true)" \
    "$docker_version" "$containerd_version"; then
    log "pinned Docker or containerd version changes; the daemon will be restarted"
    mark_daemon
  fi
  log "installing docker-ce=${ce_pin} containerd.io=${ctr_pin} + helpers"
  # shellcheck disable=SC2086
  apt-get install -y -qq --allow-downgrades \
    "docker-ce=${ce_pin}" "docker-ce-cli=${ce_pin}" "docker-ce-rootless-extras=${ce_pin}" \
    "containerd.io=${ctr_pin}" $helper_pkgs
fi
# Verify the installed versions match the pin and fail the node closed otherwise, so a
# node never runs an unintended Docker.
got_ce="$(dpkg-query -W -f='${Version}' docker-ce 2>/dev/null || true)"
got_ctr="$(dpkg-query -W -f='${Version}' containerd.io 2>/dev/null || true)"
if ! installed_matches "$got_ce" "$docker_version"; then
  echo "docker-ce version mismatch after install: installed ${got_ce:-none}, pinned ${docker_version}" >&2
  exit 5
fi
if ! installed_matches "$got_ctr" "$containerd_version"; then
  echo "containerd.io version mismatch after install: installed ${got_ctr:-none}, pinned ${containerd_version}" >&2
  exit 5
fi

# 3. Ubuntu 24.04 lets only programs with an AppArmor profile create user
#    namespaces. Give rootlesskit one if no installed profile covers it.
if [ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ] &&
   [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" = 1 ]; then
  rk="$(command -v rootlesskit)"
  if ! grep -rqsF "$rk" /etc/apparmor.d/ --include='*' 2>/dev/null; then
    cat > /etc/apparmor.d/sam-rootlesskit <<PROFILE
abi <abi/4.0>,
include <tunables/global>

profile sam-rootlesskit ${rk} flags=(unconfined) {
  userns,
  include if exists <local/sam-rootlesskit>
}
PROFILE
    apparmor_parser -r /etc/apparmor.d/sam-rootlesskit
    log "loaded AppArmor profile for ${rk}"
  fi
fi

# 4. Containers may use ping (rootless containers open ICMP sockets as the user).
cat > /etc/sysctl.d/99-sam-rootless-docker.conf <<'SYSCTL'
net.ipv4.ping_group_range = 0 2147483647
SYSCTL
sysctl -q -p /etc/sysctl.d/99-sam-rootless-docker.conf

# 5. The user's systemd instance hands every cgroup controller to its
#    containers. It stays in user-<uid>.slice: runc, running as root inside
#    RootlessKit's user namespace, asks the session bus for its OwnerUID to
#    decide whether to use the user or the system systemd, and systemd derives
#    OwnerUID from that slice name. Moved anywhere else, runc picks the system
#    bus and every container start fails ("Interactive authentication
#    required"). The node's workload memory cap and CPU weight are copied onto
#    that slice instead, so rootless containers are bounded as root's are.
install -d -m 0755 /etc/systemd/system/user@.service.d "/etc/systemd/system/user-${uid}.slice.d"
write_if_changed /etc/systemd/system/user@.service.d/50-sam-delegate.conf 0644 <<'UNIT' && mark_manager
[Service]
Delegate=cpu cpuset io memory pids
UNIT
if [ -e "/etc/systemd/system/user@${uid}.service.d/50-sam-workload-slice.conf" ]; then
  rm -f "/etc/systemd/system/user@${uid}.service.d/50-sam-workload-slice.conf"
  mark_manager
fi
slice_memory_max="$(systemctl show "$slice" -p MemoryMax --value 2>/dev/null || true)"
slice_cpu_weight="$(systemctl show "$slice" -p CPUWeight --value 2>/dev/null || true)"
case "$slice_memory_max" in ''|*[!0-9]*) slice_memory_max=infinity ;; *) ;; esac
case "$slice_cpu_weight" in ''|*[!0-9]*) slice_cpu_weight=100 ;; *) ;; esac
write_if_changed "/etc/systemd/system/user-${uid}.slice.d/50-sam-headroom.conf" 0644 <<UNIT || true
[Slice]
MemoryAccounting=yes
MemoryMax=${slice_memory_max}
CPUWeight=${slice_cpu_weight}
UNIT

# 5b. The metadata block, at boot, before the user's manager (and so any container
#     a restart policy brings back) starts. The agent adds the same rules again when it
#     starts and checks them on every heartbeat; this unit covers the seconds between
#     boot and the agent. The manager requires it, so if the rules cannot be added no
#     container runs. It orders after netfilter-persistent, whose restore replaces the
#     filter table. The rules match the Docker user and its subordinate id range (a
#     process of that user can take those ids outside RootlessKit), for the IPv4
#     metadata addresses (169.254.42.42 is Scaleway's) and, where the VM has IPv6,
#     GCE's IPv6 metadata address. The agent runs the same script (MetadataBlockScript
#     in host.go), so this is the only list of rules.
subuid_range="$(awk -F: -v u="$user" -v id="$uid" '($1 == u || $1 == id) { print $2 "-" ($2 + $3 - 1); exit }' /etc/subuid)"
if [ -z "$subuid_range" ]; then
  echo "no subordinate uid range for ${user}" >&2
  exit 2
fi
block_script=/usr/local/lib/sam/sam-docker-metadata-block.sh
install -d -m 0755 /usr/local/lib/sam
write_if_changed "$block_script" 0755 <<SCRIPT || true
#!/bin/sh
# Generated by the SAM VM agent. Drops the SAM Docker user's traffic to the cloud
# metadata service: adds each rule only if it is missing, then checks that every rule
# is there and exits nonzero naming the first one that is not. The boot unit and the
# agent (on start and every heartbeat) both run this script.
set -e
block() {
  "\$1" -w -C OUTPUT -m owner --uid-owner "\$2" -d "\$3" -j DROP 2>/dev/null || "\$1" -w -I OUTPUT 1 -m owner --uid-owner "\$2" -d "\$3" -j DROP
  if ! "\$1" -w -C OUTPUT -m owner --uid-owner "\$2" -d "\$3" -j DROP 2>/dev/null; then
    echo "metadata block for uid \$2 to \$3 (\$1) is missing after adding it" >&2
    exit 1
  fi
}
for owner in ${uid} ${subuid_range}; do
  block iptables "\$owner" 169.254.169.254
  block iptables "\$owner" 169.254.42.42
  if [ -e /proc/net/if_inet6 ]; then
    block ip6tables "\$owner" fd20:ce::254
  fi
done
SCRIPT
write_if_changed /etc/systemd/system/sam-docker-metadata-block.service 0644 <<UNIT || true
[Unit]
Description=Keep the SAM Docker user's containers away from the cloud metadata service
DefaultDependencies=no
After=local-fs.target netfilter-persistent.service
Before=user@${uid}.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${block_script}

[Install]
WantedBy=multi-user.target
UNIT
install -d -m 0755 "/etc/systemd/system/user@${uid}.service.d"
write_if_changed "/etc/systemd/system/user@${uid}.service.d/40-sam-metadata-block.conf" 0644 <<'UNIT' && mark_manager
[Unit]
Requires=sam-docker-metadata-block.service
After=sam-docker-metadata-block.service
UNIT

# 6. The daemon itself: a user unit only this user starts. Its configuration is kept
#    in a root-owned directory, never in the user's home: root must not write along
#    paths the Docker user controls, where a link could turn the write onto any file.
daemon_config=/etc/sam-docker/daemon.json
case "$net" in
  pasta) port_driver=implicit ;;
  slirp4netns) port_driver=builtin ;;
  *) echo "unknown network driver: $net" >&2; exit 2 ;;
esac
write_if_changed /etc/systemd/user/sam-docker.service 0644 <<UNIT && mark_daemon
[Unit]
Description=Docker for SAM workspaces (rootless)
ConditionUser=${user}

[Service]
Environment=PATH=/usr/bin:/usr/sbin:/bin:/sbin
# The session bus runc asks (see step 5), and the runtime directory it lives in.
Environment=XDG_RUNTIME_DIR=%t
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=%t/bus
Environment=DOCKERD_ROOTLESS_ROOTLESSKIT_NET=${net}
Environment=DOCKERD_ROOTLESS_ROOTLESSKIT_PORT_DRIVER=${port_driver}
ExecStart=/usr/bin/dockerd-rootless.sh --config-file=${daemon_config}
ExecReload=/bin/kill -s HUP \$MAINPID
TimeoutSec=0
RestartSec=2
Restart=always
StartLimitBurst=3
LimitNOFILE=infinity
LimitNPROC=infinity
LimitCORE=infinity
TasksMax=infinity
Delegate=yes
Type=notify
NotifyAccess=all
KillMode=mixed

[Install]
WantedBy=default.target
UNIT
# The root daemon's DNS servers and log driver, without root-only settings
# (cgroup-parent, live-restore).
install -d -m 0755 /etc/sam-docker
if [ -s /etc/docker/daemon.json ]; then
  daemon_json="$(jq 'del(."cgroup-parent", ."live-restore")' /etc/docker/daemon.json)"
else
  daemon_json='{}'
fi
# A here-string, not a pipe: a pipe would run write_if_changed in a subshell, where its
# exit on a failed write would not stop this script.
write_if_changed "$daemon_config" 0644 <<< "$daemon_json" && mark_daemon

# 7. Root's Docker stays off on this node, masked so nothing starts it again, and the
#    node fails closed if it is still running.
systemctl disable --now docker.socket docker.service containerd.service >/dev/null 2>&1 || true
systemctl mask docker.socket docker.service containerd.service >/dev/null
for unit in docker.socket docker.service containerd.service; do
  if systemctl is-active -q "$unit"; then
    echo "root's ${unit} is still running" >&2
    exit 7
  fi
done

systemctl daemon-reload
systemctl enable sam-docker-metadata-block.service >/dev/null 2>&1
# start, never restart: the user's manager requires this unit, and systemd passes an
# explicit restart of a required unit on to the units requiring it, which would stop
# every workspace container on each agent start. The rules are applied directly too,
# since start does nothing for a unit that is already active.
systemctl start sam-docker-metadata-block.service
"$block_script"
loginctl enable-linger "$user"
# Restarting the user's manager or daemon would stop every workspace container
# on the node, so only do it when its configuration changed.
if [ "$manager_changed" = 1 ] && systemctl is-active -q "user@${uid}.service"; then
  log "user manager configuration changed; restarting it"
  systemctl restart "user@${uid}.service"
else
  systemctl start "user@${uid}.service"
fi
rm -f "$state_dir/manager-restart-pending"
for _ in $(seq 1 30); do
  [ -S "/run/user/${uid}/bus" ] && break
  sleep 1
done
userctl() { systemctl --user -M "${user}@" "$@"; }
userctl daemon-reload
userctl enable sam-docker.service >/dev/null 2>&1
if [ "$daemon_changed" = 1 ]; then
  userctl restart sam-docker.service
else
  userctl start sam-docker.service
fi
rm -f "$state_dir/daemon-restart-pending"
sock="/run/user/${uid}/docker.sock"
for _ in $(seq 1 60); do
  if DOCKER_HOST="unix://${sock}" docker info >/dev/null 2>&1; then
    log "daemon ready uid=${uid} socket=${sock} net=${net}"
    exit 0
  fi
  sleep 1
done
echo "rootless Docker did not answer on ${sock}" >&2
userctl --no-pager status sam-docker.service >&2 || true
exit 1
