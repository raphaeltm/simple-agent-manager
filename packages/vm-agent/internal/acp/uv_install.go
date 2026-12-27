package acp

import _ "embed" // Register go:embed support for the installers below.

// uvInstallScript comes before the uv command of an agent that is a Python program.
//
//go:embed uv_install.sh
var uvInstallScript string

// ampPatchScript corrects acp-amp and amp-sdk after their install: error messages, tool servers given in
// a private file, and threads that are private by default. The Instant image runs the same file, which names the image's
// folder (apps/api/container-entrypoints/patch-acp-amp.py).
//
//go:embed patch-acp-amp.py
var ampPatchScript string

// ampPatchCommand runs the patch with acp-amp's own Python. The quoted delimiter keeps the shell out of
// the program.
var ampPatchCommand = `sed "s|/opt/uv-tools|$UV_TOOL_DIR|" <<'SAM_AMP_PATCH' | "$UV_TOOL_DIR/acp-amp/bin/python" -I -
` + ampPatchScript + `SAM_AMP_PATCH
`

// ampPatchCheck passes when acp-amp has the correction above. uv makes the command a link into the
// tool's folder, wherever that is. An Amp without it would put tokens on a command line.
const ampPatchCheck = `amp_link="$(readlink "$(command -v acp-amp)")" && grep -q 'mcp_config=mcp_file,' "${amp_link%/bin/*}/lib/python3.12/site-packages/acp_amp/driver/python_sdk.py" 2>/dev/null`
