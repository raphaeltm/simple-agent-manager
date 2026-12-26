/**
 * The script behind the "add a machine" command. POSIX sh: it only fetches the agent binary for
 * this processor and hands over. Everything else is in the agent (`vm-agent machine install`).
 */
export function buildMachineInstallScript(apiUrl: string, release: string | null): string {
  const releaseQuery = release ? `&release=${release}` : '';
  return `#!/bin/sh
# Adds this machine to SAM. Usage: curl -fsSL ${apiUrl}/api/machines/install.sh | sudo sh -s -- --code <code>
set -eu

fail() { echo "sam: $*" >&2; exit 1; }

main() {
  code="\${SAM_JOIN_CODE:-}"
  while [ $# -gt 0 ]; do
    case "$1" in
      --code) [ $# -ge 2 ] || fail "--code needs a value"; code="$2"; shift 2 ;;
      *) fail "unknown option: $1" ;;
    esac
  done
  [ -n "$code" ] || fail "a join code is needed: add --code <code>"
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
  SAM_JOIN_CODE="$code" "$tmp/vm-agent" machine install --url "${apiUrl}"
}

# Called last, so a half-downloaded script does nothing.
main "$@"
`;
}
