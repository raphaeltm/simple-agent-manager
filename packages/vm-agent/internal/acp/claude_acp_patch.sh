#!/bin/sh
# Turns the globally installed stock Claude ACP 0.102.0 into SAM's 0.102.0-sam-s1.
#
# Stock Claude ACP steers a running turn at SDK priority "now". If the model has
# tool calls queued, Claude Code cancels them and answers each with a canned
# result telling the model "The user doesn't want to take this action right now.
# STOP ...", a stop the person never asked for. Priority "next" delivers the same
# message between tool calls and cancels nothing. The version string changes so
# the VM agent can tell the patched build from the stock one; only the patched
# build is steered (session_host_steering.go).
#
# Runs on every Claude start once the adapter is runnable (agent_install.go,
# best-effort: a failure leaves the stock adapter running with steering off)
# and in the Instant image build (Dockerfile.vm-agent-container, where it fails
# the build). Patches the adapter found on PATH, the one that runs. Accepts
# stock or already-patched files, checks every result by sha256, and fails on
# anything else. No network access; a no-op checksum read once applied.
set -eu

bin="$(command -v claude-agent-acp)" || { echo 'Claude ACP patch: claude-agent-acp is not on PATH' >&2; exit 1; }
entry="$(readlink -f "$bin")"
root="${entry%/dist/index.js}"
if [ "$root" = "$entry" ]; then
  echo "Claude ACP patch: $bin does not resolve to an npm package ($entry)" >&2
  exit 1
fi
agent="$root/dist/acp-agent.js"
manifest="$root/package.json"
stock_agent=691ae93c84d169a77bfd820dec261e505d056ab131791f841eb224aeedadd7af
stock_manifest=f9a10e056ff8efc5382562b5184aa5f205d634f34dbf834385cad256af7ed117
patched_agent=af5a2d66049c46392f3afa14d413ea0825f95f4fe60893e6e2eb637b83a7cb44
patched_manifest=cce228a7208ef72d38bd32f4417805395f6fe501a81554aaf53d5cd8768e1a36

sum() {
  target="$1"
  sha256sum "$target" | cut -d ' ' -f 1
}
require() {
  file="$1"
  want="$2"
  found="$(sum "$file")"
  if [ "$found" != "$want" ]; then
    echo "Claude ACP patch: $file has sha256 '$found', expected stock or patched 0.102.0" >&2
    exit 1
  fi
}

# The version is rewritten only after the steering change is verified, so a
# half-patched install can never report the version the VM agent steers.
if [ "$(sum "$agent")" = "$stock_agent" ]; then
  sed -i 's/^const STEER_PRIORITY_NOW = "now";$/const STEER_PRIORITY_NOW = "next";/' "$agent"
fi
require "$agent" "$patched_agent"
if [ "$(sum "$manifest")" = "$stock_manifest" ]; then
  sed -i 's/^  "version": "0.102.0",$/  "version": "0.102.0-sam-s1",/' "$manifest"
fi
require "$manifest" "$patched_manifest"
# Re-check the adapter in case a concurrent reinstall replaced it meanwhile.
require "$agent" "$patched_agent"
