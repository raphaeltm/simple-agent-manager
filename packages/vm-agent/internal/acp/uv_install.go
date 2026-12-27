package acp

import _ "embed" // Register go:embed support for the installers below.

// uvInstallScript comes before the uv command of an agent that is a Python program.
//
//go:embed uv_install.sh
var uvInstallScript string

// ampPatchScript corrects acp-amp and amp-sdk after their install: error messages, MCP servers, and
// threads that are private by default. The Instant image runs the same file, which names the image's
// folder (apps/api/container-entrypoints/patch-acp-amp.py).
//
//go:embed patch-acp-amp.py
var ampPatchScript string

// ampPatchCommand runs the patch with acp-amp's own Python. The quoted delimiter keeps the shell out of
// the program.
var ampPatchCommand = `sed "s|/opt/uv-tools|$UV_TOOL_DIR|" <<'SAM_AMP_PATCH' | "$UV_TOOL_DIR/acp-amp/bin/python" -I -
` + ampPatchScript + `SAM_AMP_PATCH
`
