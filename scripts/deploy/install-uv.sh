#!/usr/bin/env bash
# Install the uv release apps/api/Dockerfile.vm-agent-container pins into the given directory.
# container-image-fingerprints.ts resolves that image's PyPI tools with it, to notice upstream
# releases. Without uv only that image is built instead of reused, so this never fails a deploy.
set -euo pipefail
: "${1:?Usage: install-uv.sh <directory>}"
version=0.13.8
sha256=4d8fa56e00f16b66feecacbd943773c61d61ab768b13856de350d86fd8740e2f
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
if curl -LsSf --proto '=https' --proto-redir '=https' -o "$work/install.sh" "https://astral.sh/uv/$version/install.sh" &&
  echo "$sha256  $work/install.sh" | sha256sum --check --status; then
  # The script checks the sha256 of the uv archive it downloads. It gets none of the deploy's
  # environment, which holds credentials.
  env -i PATH="$PATH" HOME="$work" UV_INSTALL_DIR="$1" UV_NO_MODIFY_PATH=1 sh "$work/install.sh" ||
    echo "::warning::uv install failed; the VM-agent image will be built, not reused"
else
  echo "::warning::uv installer missing or changed; the VM-agent image will be built, not reused"
fi
