package acp

import _ "embed" // Register go:embed support for the shared patch script below.

const claudeACPAdapterName = "@agentclientprotocol/claude-agent-acp"

// claudeACPSteerSafeVersion is the version SAM's patched Claude ACP reports
// once claude_acp_patch.sh has run: stock 0.102.0 with steers sent at SDK
// priority "next" instead of "now". Live steering is enabled for this build
// only (session_host_steering.go).
const claudeACPSteerSafeVersion = "0.102.0-sam-s1"

// claudeACPPatchScript patches the globally installed stock adapter in place and
// verifies the result by checksum, failing closed on any other input. Shared
// with the Instant image through Makefile prepare-container.
//
//go:embed claude_acp_patch.sh
var claudeACPPatchScript string
