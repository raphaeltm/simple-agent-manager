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
#   deploy:    build-linux-amd64 build-linux-arm64 prepare-builder with GO_VERSION=<x.y.z>
#              exported, as every GitHub workflow does for actions/setup-go (Actions deploy path)
#   installer: build-all with no GO_VERSION, CGO_ENABLED=1 and a foreign GOFLAGS exported
#              (installer path; a caller asking for cgo or passing its own go flags)
#   no-cc:     build-linux-amd64 build-linux-arm64 prepare-builder with no usable C compiler
#              and GOAMD64=v3 exported
# and requires identical sha256 per architecture, no ELF interpreter (static), and a
# CGO_ENABLED=0 build setting. Before the fix the deploy binary was dynamic, embedded
# "1.26.11" where the installer embedded "go1.26.11", and the no-cc build failed outright.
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
  # (A tracked file deleted locally is skipped rather than failing the copy.)
  (cd "$repo_root/packages/vm-agent" && git ls-files -z --cached --others --exclude-standard --deduplicate \
    | while IFS= read -r -d '' f; do [ -e "$f" ] && printf '%s\0' "$f"; done \
    | xargs -0 -r cp --parents -t "${src[$env_name]}")
done

run_build() {
  local env_name=$1; shift
  echo "== $env_name: $*"
  # Start from a neutral environment for the variables each case sets on purpose.
  env -u GO_VERSION -u GOFLAGS -u GOAMD64 -u GOARM64 -u CGO_ENABLED -u CC -u CXX \
    GOCACHE="$work/gocache-$env_name" "$@"
}

go_version_number=$(go env GOVERSION | sed 's/^go//')
(cd "${src[deploy]}" && run_build deploy GO_VERSION="$go_version_number" \
  make build-linux-amd64 build-linux-arm64 build-darwin-arm64 prepare-builder CONTAINER_ARTIFACT_DIR=bin \
  VERSION="$version" BUILD_DATE="$build_date")
(cd "${src[installer]}" && run_build installer CGO_ENABLED=1 GOFLAGS=-tags=sam_ambient_probe \
  make build-all VERSION="$version" BUILD_DATE="$build_date")
(cd "${src[no-cc]}" && run_build no-cc CC=/nonexistent/sam-no-c-compiler CXX=/nonexistent/sam-no-cxx-compiler GOAMD64=v3 \
  make build-linux-amd64 build-linux-arm64 build-darwin-arm64 prepare-builder CONTAINER_ARTIFACT_DIR=bin \
  VERSION="$version" BUILD_DATE="$build_date")

status=0
check_binary() {
  local label=$1 bin=$2 headers settings
  # Captured first: `cmd | grep -q` under pipefail can report the producer's SIGPIPE.
  # A Mac binary is not ELF, and always links the system library.
  headers=""
  [[ $bin == *darwin* ]] || headers=$(readelf -lW "$bin")
  settings=$(go version -m "$bin")
  if grep -q 'INTERP' <<<"$headers"; then
    echo "::error::$label has an ELF interpreter (dynamically linked)" >&2
    status=1
  fi
  if ! grep -Eq '^[[:space:]]+build[[:space:]]+CGO_ENABLED=0$' <<<"$settings"; then
    echo "::error::$label was not built with CGO_ENABLED=0" >&2
    status=1
  fi
}

# compare <artifact name> <env>...: same bytes in every listed environment, each static.
compare() {
  local name=$1 first="" env_name bin sum; shift
  for env_name in "$@"; do
    bin="${src[$env_name]}/bin/$name"
    sum=$(sha256sum "$bin" | cut -d' ' -f1)
    echo "$name $env_name sha256=$sum"
    check_binary "$env_name $name" "$bin"
    if [ -z "$first" ]; then
      first=$sum
    elif [ "$sum" != "$first" ]; then
      echo "::error::$name bytes differ between build environments ($env_name sha256=$sum, first sha256=$first)" >&2
      status=1
    fi
  done
}

compare vm-agent-linux-amd64 deploy installer no-cc
compare vm-agent-linux-arm64 deploy installer no-cc
compare vm-agent-darwin-arm64 deploy installer no-cc
compare sam-builder-linux-amd64 deploy no-cc

[ "$status" -eq 0 ] && echo "VM-agent linux/amd64, linux/arm64, darwin/arm64 and sam-builder builds are cgo-free and byte-identical across environments"
exit "$status"
