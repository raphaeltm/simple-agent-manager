#!/usr/bin/env bash
set -euo pipefail
[[ $# -eq 5 ]] || { echo "usage: $0 <cli-source> <adapter-source> <codex-binary> <adapter-dist-index.js> <codex-code-mode-host>" >&2; exit 2; }
script_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
cli_source=$1
adapter_source=$2
cli_binary=$3
adapter_binary=$4
host_binary=$5
read -r cli_name cli_tag cli_commit cli_patch_hash < "$script_dir/pinned-codex-local.provenance"
read -r adapter_name adapter_tag adapter_commit adapter_patch_hash < <(sed -n '2p' "$script_dir/pinned-codex-local.provenance")
read -r host_name host_tag host_commit host_source_kind < <(sed -n '3p' "$script_dir/pinned-codex-local.provenance")
read -r archive_name archive_file archive_hash archive_binary_hash < <(sed -n '4p' "$script_dir/pinned-codex-local.provenance")
read -r signature_name signature_file signature_hash signature_identity < <(sed -n '5p' "$script_dir/pinned-codex-local.provenance")
[[ "$cli_name" == cli && "$adapter_name" == adapter && "$host_name" == official-code-mode-host ]] || exit 1
[[ "$host_tag" == "$cli_tag" && "$host_commit" == "$cli_commit" && "$host_source_kind" == unpatched-upstream ]] || exit 1
[[ "$archive_name" == official-host-archive && "$archive_file" == codex-code-mode-host-x86_64-unknown-linux-musl.tar.gz && "$archive_hash" == f3a06d6cbb093796a7bb05e4fd5bf49830f4f4f7c1ad1370bf3d6a19132512ce ]] || exit 1
[[ "$signature_name" == official-host-sigstore && "$signature_file" == codex-code-mode-host-x86_64-unknown-linux-musl.sigstore && "$signature_hash" == ca065a43f3193d032112acf2a63fd63ae0c1ac440fb83034229d86c0b1f16dfb && "$signature_identity" == https://github.com/openai/codex/.github/workflows/rust-release.yml@refs/tags/rust-v0.177.3 ]] || exit 1
[[ "$(git -C "$cli_source" rev-parse HEAD)" == "$cli_commit" ]]
[[ "$(git -C "$cli_source" rev-parse "$cli_tag^{commit}")" == "$cli_commit" ]]
[[ "$(git -C "$adapter_source" rev-parse HEAD)" == "$adapter_commit" ]]
[[ "$(git -C "$adapter_source" rev-parse "$adapter_tag^{commit}")" == "$adapter_commit" ]]
cli_patch="$script_dir/patches/codex-cli-rust-v0.177.3-explicit-mcp.patch"
adapter_patch="$script_dir/patches/codex-acp-v2.14.0-sam-c3.1.patch"
[[ "$(sha256sum "$cli_patch" | cut -d' ' -f1)" == "$cli_patch_hash" ]]
[[ "$(sha256sum "$adapter_patch" | cut -d' ' -f1)" == "$adapter_patch_hash" ]]
cmp -s "$cli_patch" <(git -C "$cli_source" diff --full-index -U0 -- codex-rs ':!codex-rs/Cargo.lock')
cmp -s "$adapter_patch" <(git -C "$adapter_source" diff --full-index -U0 -- src package.json package-lock.json)
[[ "$(sha256sum "$cli_binary" | cut -d' ' -f1)" == "$(sed -n '1s/ .*//p' "$script_dir/pinned-codex-local.sha256")" ]]
[[ "$(sha256sum "$adapter_binary" | cut -d' ' -f1)" == "$(sed -n '2s/ .*//p' "$script_dir/pinned-codex-local.sha256")" ]]
[[ "$(sha256sum "$host_binary" | cut -d' ' -f1)" == "$(sed -n '3s/ .*//p' "$script_dir/pinned-codex-local.sha256")" ]]
[[ "$archive_binary_hash" == "$(sed -n '3s/ .*//p' "$script_dir/pinned-codex-local.sha256")" ]]
[[ -x "$host_binary" ]]
[[ "$("$cli_binary" --version)" == "codex-cli 0.177.3-sam-c3.1" ]]
[[ "$(node "$adapter_binary" --version)" == "@agentclientprotocol/codex-acp 2.14.0-sam-c3.1" ]]
echo "pinned HEAD/tag commits, scoped unstaged diffs (CLI excludes Cargo.lock), patch/artifact hashes and runtime identities verified"
