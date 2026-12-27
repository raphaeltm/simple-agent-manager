# Finds a place for uv and for its tools. The uv command of the agent follows in the same script.
set -eu
if [ -n "${SAM_AGENT_HOME:-}" ]; then
  # Where SAM_AGENT_HOME is set, an agent does not run as root and has no other folder of its own.
  UV_TOOL_BIN_DIR=$SAM_AGENT_HOME/bin
  UV_TOOL_DIR=$SAM_AGENT_HOME/share/uv/tools
  UV_PYTHON_INSTALL_DIR=$SAM_AGENT_HOME/share/uv/python
else
  UV_TOOL_BIN_DIR=/usr/local/bin
  UV_TOOL_DIR=/opt/uv-tools
  UV_PYTHON_INSTALL_DIR=/opt/uv-python
fi
export UV_TOOL_BIN_DIR UV_TOOL_DIR UV_PYTHON_INSTALL_DIR
uv_work=$(mktemp -d)
trap 'rm -rf "$uv_work"' 0
trap 'exit 1' HUP INT TERM
mkdir "$uv_work/bin"
# A uv that is already there stays the one everybody else uses: ours is then only for this install.
uv_dir=$UV_TOOL_BIN_DIR
if command -v uv >/dev/null 2>&1; then
  uv_dir=$uv_work/bin
fi
PATH=$uv_dir:$uv_work/bin:$PATH
# Older versions of macOS have no sha256sum, and without it uv's installer checks nothing.
if ! command -v sha256sum >/dev/null 2>&1; then
  printf '#!/bin/sh\nexec shasum -a 256 "$@"\n' >"$uv_work/bin/sha256sum"
  chmod 755 "$uv_work/bin/sha256sum"
fi
# The same release as the Instant image (apps/api/Dockerfile.vm-agent-container). Its installer checks
# the archive it downloads.
curl --proto =https --proto-redir =https -fLsS --retry 2 https://astral.sh/uv/0.13.8/install.sh -o "$uv_work/install.sh"
echo "4d8fa56e00f16b66feecacbd943773c61d61ab768b13856de350d86fd8740e2f  $uv_work/install.sh" | sha256sum -c -
UV_UNMANAGED_INSTALL=$uv_dir sh "$uv_work/install.sh"
hash -r
