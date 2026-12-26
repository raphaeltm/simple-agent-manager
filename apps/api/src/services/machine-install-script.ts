/**
 * The script behind the "add a machine" command. POSIX sh, for Linux and macOS: it only fetches
 * the agent binary for this system and hands over. Everything else is in the agent
 * (`vm-agent machine install`), so there is one implementation for every system.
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
  for tool in curl tar git; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed. Install it and run this again."
  done

  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail "this system is not supported" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) fail "this processor is not supported" ;;
  esac

  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "sam: downloading the agent ($os $arch)"
  curl -fsSL "${apiUrl}/api/agent/download?os=$os&arch=$arch${releaseQuery}" -o "$tmp/vm-agent" ||
    fail "the agent could not be downloaded"
  chmod 0755 "$tmp/vm-agent"
  SAM_JOIN_CODE="$code" "$tmp/vm-agent" machine install --url "${apiUrl}"
}

# Called last, so a half-downloaded script does nothing.
main "$@"
`;
}
