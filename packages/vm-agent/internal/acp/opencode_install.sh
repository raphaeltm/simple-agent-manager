#!/bin/sh
set -eu

version=2.2.5-sam-s1
# macOS has all of these.
if [ "$(uname -s)" != Darwin ] && { ! command -v curl >/dev/null || ! command -v tar >/dev/null || ! command -v sha256sum >/dev/null || ! command -v gzip >/dev/null; }; then
  if command -v apt-get >/dev/null; then
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ca-certificates curl tar gzip coreutils
  elif command -v apk >/dev/null; then
    apk add --no-cache ca-certificates curl tar gzip coreutils
  else
    echo 'OpenCode installer requires curl, tar, gzip and sha256sum' >&2
    exit 1
  fi
fi
case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) target=linux-x64-baseline ;;
  Linux/aarch64|Linux/arm64) target=linux-arm64 ;;
  Darwin/arm64) target=darwin-arm64 ;;
  *) echo 'OpenCode: unsupported platform' >&2; exit 1 ;;
esac
# Baseline avoids an AVX2 requirement on older x64 VM hosts.
if ldd --version 2>&1 | grep -qi musl || ls /lib/ld-musl-*.so.1 >/dev/null 2>&1; then target="$target-musl"; fi
case "$target" in
  *-musl)
    # Unlike the glibc release, Bun's musl binary dynamically links libstdc++.
    if command -v apk >/dev/null && ! apk info -e libstdc++ >/dev/null 2>&1; then
      apk add --no-cache libstdc++
    fi
    ;;
  *) : ;;
esac
case "$target" in
  linux-x64-baseline) digest=3547aad5f40c4dd701423b7566875eb232948192762ab4300db94f17a7d8586e ;;
  linux-x64-baseline-musl) digest=28d84822ce270d830c1db79a43d82f4631c16e56124b0daaacc7377170074d0c ;;
  linux-arm64) digest=b1850c2332f2352b8e2b2a9fda76d7854756151a62879f2c8e266420ea710a81 ;;
  linux-arm64-musl) digest=b0337cff62d5b755969609da3a3bd52024fc3084dfcacca176610290fc775b16 ;;
  darwin-arm64) digest=25ba9908979fa7d764792c82589b4b5768ab1511154e0317d98aa77d216ce767 ;;
  *) echo 'OpenCode: unsupported release target' >&2; exit 1 ;;
esac
url="https://github.com/raphaeltm/simple-agent-manager/releases/download/opencode-v$version/opencode-$target.tar.gz"
if [ "$target" = darwin-arm64 ]; then
  # SAM builds OpenCode for Linux only. A Mac gets OpenCode's own signed build of that version, which
  # takes a message sent during a turn after the turn.
  version=${version%-sam-*}
  url="https://github.com/anomalyco/opencode/releases/download/v$version/opencode-$target.zip"
  sha256sum() { shasum -a 256 "$@"; }
fi

destination=${SAM_AGENT_HOME:+$SAM_AGENT_HOME/bin}
if [ -z "$destination" ]; then
  # npm prefixes (including nvm) often precede /usr/local/bin in PATH. Replace
  # the executable SAM actually resolves so a v1 symlink cannot shadow v2.
  existing=$(command -v opencode || true)
  case "$existing" in
    /*) destination=${existing%/*} ;;
    *) destination=/usr/local/bin ;;
  esac
fi
mkdir -p "$destination"
# Stage on the destination filesystem so replacing an old npm symlink is atomic.
stage=$(mktemp -d "$destination/.opencode-install.XXXXXX")
trap 'rm -rf "$stage"' 0
trap 'exit 1' HUP INT TERM
curl --proto =https --proto-redir =https -fLsS --retry 2 "$url" -o "$stage/archive.tar.gz"
printf '%s  %s\n' "$digest" "$stage/archive.tar.gz" | sha256sum -c -
# Apple's tar also opens a zip.
tar -xzf "$stage/archive.tar.gz" -C "$stage" opencode
chmod 755 "$stage/opencode"
[ "$("$stage/opencode" --version)" = "opencode v$version" ]
mv -f "$stage/opencode" "$destination/opencode"
hash -r
# Validate the command that the agent launcher will resolve, not just the stage.
[ "$(opencode --version)" = "opencode v$version" ]
