#!/usr/bin/env bash

set -euo pipefail

: "${R2_BUCKET:?R2_BUCKET is required}"
# The release key is the VM-agent release (a content hash of the build inputs
# under packages/vm-agent), not the deployment commit: see resolve-vm-agent-release.sh.
: "${VM_AGENT_RELEASE:?VM_AGENT_RELEASE is required}"
: "${GITHUB_WORKSPACE:?GITHUB_WORKSPACE is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

publish_agent_artifact() {
  local target="$1"
  local legacy="${2:-false}"
  local source_path="$GITHUB_WORKSPACE/packages/vm-agent/bin/vm-agent-$target"
  local object_path="$R2_BUCKET/agents/releases/$VM_AGENT_RELEASE/vm-agent-$target"
  if [ "$legacy" = true ]; then
    object_path="$R2_BUCKET/agents/vm-agent-$target"
  fi
  local existing_path="$RUNNER_TEMP/vm-agent-$target.existing"
  local get_output
  local source_sha
  local existing_sha

  # Wrangler v4: R2 commands default to local; --remote is required.
  if get_output=$(pnpm --filter @simple-agent-manager/api exec wrangler r2 object get "$object_path" --file "$existing_path" --remote 2>&1); then
    # Existing legacy callers may still require these exact bytes during a
    # partial deploy. Seed a fresh installation once, never advance this key.
    if [ "$legacy" = true ]; then
      rm -f "$existing_path"
      echo "Preserving existing legacy VM-agent artifact $object_path"
      return 0
    fi
    source_sha=$(sha256sum "$source_path" | cut -d' ' -f1)
    existing_sha=$(sha256sum "$existing_path" | cut -d' ' -f1)
    rm -f "$existing_path"
    if [ "$source_sha" != "$existing_sha" ]; then
      echo "::error::Refusing to overwrite immutable VM-agent artifact $object_path (existing sha256=$existing_sha, built sha256=$source_sha)"
      return 1
    fi
    echo "Reusing identical immutable VM-agent artifact $object_path"
    return 0
  fi

  rm -f "$existing_path"
  if ! echo "$get_output" | grep -q "The specified key does not exist."; then
    echo "$get_output"
    echo "::error::Could not verify whether immutable VM-agent artifact exists: $object_path"
    return 1
  fi

  pnpm --filter @simple-agent-manager/api exec wrangler r2 object put "$object_path" --file "$source_path" --remote
}

publish_agent_artifact linux-amd64
publish_agent_artifact linux-arm64
# Macs people add themselves (packages/vm-agent/internal/machine). They have no legacy key: without a pinned release the install script refuses Macs.
publish_agent_artifact darwin-arm64
# skip_agent and unpinned development callers retain the legacy download path.
# New installations need it initialized too; established installations keep it.
publish_agent_artifact linux-amd64 true
publish_agent_artifact linux-arm64 true
