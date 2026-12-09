#!/usr/bin/env bash
# Prove the VM-agent release binaries do not depend on the machine that built them.
#
# The deploy publishes vm-agent-linux-{amd64,arm64} under an immutable release key and
# refuses to overwrite it with different bytes (scripts/deploy/publish-vm-agent-artifacts.sh).
# GitHub Actions and the installer builder must therefore produce identical bytes. On
# 2026-12-09 they did not: the native amd64 build had cgo on, linked dynamically against
# the runner's glibc, and the installer (another base image) was refused.
#
# This builds the agent through the real Makefile targets in three environments that
# differ the way build hosts do, each from a different checkout path with its own empty
# build cache:
#   deploy:    build-linux-amd64 build-linux-arm64, ambient environment (Actions deploy path)
#   installer: build-all with CGO_ENABLED=1 exported (installer path, caller asks for cgo)
#   no-cc:     build-linux-amd64 build-linux-arm64 with no usable C compiler
# and requires identical sha256 per architecture, no ELF interpreter (static), and a
# CGO_ENABLED=0 build setting. Before the fix the deploy binary was dynamic and the no-cc
# build failed outright.
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
version="${VM_AGENT_REPRO_VERSION:-0000000000000000000000000000000000000000}"
build_date="${VM_AGENT_REPRO_BUILD_DATE:-2026-01-01T00:00:00Z}"
work=$(mktemp -d)
trap 'chmod -R u+w -- "$work" 2>/dev/null || true; rm -rf -- "$work"' EXIT

for tool in make go sha256sum readelf; do
  command -v "$tool" >/dev/null || { echo "::error::$tool is required" >&2; exit 1; }
done

# Different directory names and depths, so a leaked absolute path would change the bytes.
declare -A src=(
  [deploy]="$work/deploy/vm-agent"
  [installer]="$work/installer/nested/checkout/vm-agent"
  [no-cc]="$work/no-cc-src"
)
for env_name in "${!src[@]}"; do
  mkdir -p "${src[$env_name]}"
  # Working-tree files git would commit: uncommitted edits are tested, ignored output
  # (a stale local bin/) is not copied.
  (cd "$repo_root/packages/vm-agent" && git ls-files -z --cached --others --exclude-standard \
    | xargs -0 cp --parents -t "${src[$env_name]}")
done

run_build() {
  local env_name=$1; shift
  echo "== $env_name: $*"
  # GOFLAGS is unset because the Makefile defines a make variable of that name; one
  # inherited from the environment would be re-exported to go and break the build.
  env -u GOFLAGS GOCACHE="$work/gocache-$env_name" "$@"
}

(cd "${src[deploy]}" && run_build deploy \
  make build-linux-amd64 build-linux-arm64 VERSION="$version" BUILD_DATE="$build_date")
(cd "${src[installer]}" && run_build installer CGO_ENABLED=1 \
  make build-all VERSION="$version" BUILD_DATE="$build_date")
(cd "${src[no-cc]}" && run_build no-cc CC=/nonexistent/sam-no-c-compiler CXX=/nonexistent/sam-no-cxx-compiler \
  make build-linux-amd64 build-linux-arm64 VERSION="$version" BUILD_DATE="$build_date")

status=0
for arch in amd64 arm64; do
  first=""
  for env_name in deploy installer no-cc; do
    bin="${src[$env_name]}/bin/vm-agent-linux-$arch"
    sum=$(sha256sum "$bin" | cut -d' ' -f1)
    echo "linux/$arch $env_name sha256=$sum"
    if readelf -lW "$bin" | grep -q 'INTERP'; then
      echo "::error::$env_name linux/$arch binary has an ELF interpreter (dynamically linked): $(readelf -lW "$bin" | grep -A1 INTERP | tail -1)" >&2
      status=1
    fi
    if ! go version -m "$bin" | grep -Eq '^[[:space:]]+build[[:space:]]+CGO_ENABLED=0$'; then
      echo "::error::$env_name linux/$arch binary was not built with CGO_ENABLED=0" >&2
      status=1
    fi
    if [ -z "$first" ]; then
      first=$sum
    elif [ "$sum" != "$first" ]; then
      echo "::error::linux/$arch bytes differ between build environments ($env_name sha256=$sum, deploy sha256=$first)" >&2
      status=1
    fi
  done
done

[ "$status" -eq 0 ] && echo "VM-agent linux/amd64 and linux/arm64 builds are static and byte-identical across environments"
exit "$status"
