# Installs uv and says where its tools go. The uv command of the agent follows in the same script.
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
if [ "$(uname -s)" = Darwin ]; then
  sha256sum() { shasum -a 256 "$@"; }
fi
# The same release as the Instant image (apps/api/Dockerfile.vm-agent-container). Its installer checks
# the archive it downloads.
uv_installer=$(mktemp)
trap 'rm -f "$uv_installer"' 0
trap 'exit 1' HUP INT TERM
curl --proto =https --proto-redir =https -fLsS --retry 2 https://astral.sh/uv/0.13.8/install.sh -o "$uv_installer"
echo "4d8fa56e00f16b66feecacbd943773c61d61ab768b13856de350d86fd8740e2f  $uv_installer" | sha256sum -c -
UV_INSTALL_DIR=$UV_TOOL_BIN_DIR UV_NO_MODIFY_PATH=1 sh "$uv_installer"
PATH=$UV_TOOL_BIN_DIR:$PATH
hash -r
