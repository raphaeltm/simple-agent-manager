/** Where the agent keeps everything: `DefaultRoot` in `packages/vm-agent/internal/machine/layout.go`. */
const AGENT_ROOT = '/opt/sam';

/**
 * The script behind the "add a machine" command. POSIX sh: it only fetches the agent binary for
 * this processor and hands over. Everything else is in the agent (`vm-agent machine install`),
 * except for one check: an agent from before the machine's lock cannot refuse itself.
 */
export function buildMachineInstallScript(
  apiUrl: string,
  release: string | null,
  root = AGENT_ROOT
): string {
  const releaseQuery = release ? `&release=${release}` : '';
  return `#!/bin/sh
# Adds this machine to SAM. Usage: { echo SAM_JOIN_CODE=<code>; curl -fsSL ${apiUrl}/api/machines/install.sh; } | sudo sh
set -eu

fail() { echo "sam: $*" >&2; exit 1; }

main() {
  code="\${SAM_JOIN_CODE:-}"
  [ -n "$code" ] || fail "a join code is needed: copy the whole command from SAM"
  [ "$(id -u)" = 0 ] || fail "run this with sudo: it adds a background service"
  case "$(uname -m)" in
    x86_64|amd64) arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) fail "this processor is not supported" ;;
  esac
  case "$(uname -s)" in
    Linux)
      os=linux
      command -v docker >/dev/null 2>&1 ||
        fail "Docker is needed. Install it (https://docs.docker.com/engine/install/) and run this again."
      ;;
    Darwin)
      os=darwin
      # A terminal that runs in Rosetta says x86_64 on a Mac with Apple silicon.
      [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] || fail "only Macs with Apple silicon can be added"
      arch=arm64
${release ? '' : '      fail "this SAM installation has no agent for Macs. Deploy it with the VM agent first"\n'}      ;;
    *) fail "only Linux machines and Macs can be added" ;;
  esac

  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "sam: downloading the agent"
  curl -fsSL "${apiUrl}/api/agent/download?os=$os&arch=$arch${releaseQuery}" -o "$tmp/vm-agent" ||
    fail "the agent could not be downloaded"
  chmod 0755 "$tmp/vm-agent"
  # An agent that does not know the lock of this machine would ignore it. Any odd answer counts as that.
  if [ -e "${root}/state/lock.json" ]; then
    [ "$("$tmp/vm-agent" machine lock-version 2>/dev/null)" -ge 1 ] 2>/dev/null ||
      fail "this machine has a lock, and the version of SAM's program here is too old to know it. Nothing was changed. Update your SAM installation, or remove the lock first: sudo ${root}/bin/vm-agent machine unlock"
  fi
  SAM_JOIN_CODE="$code" "$tmp/vm-agent" machine install --url "${apiUrl}"
}

# Called last, so a half-downloaded script does nothing.
main
`;
}
