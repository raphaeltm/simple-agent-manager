package acp

import (
	"fmt"
	"runtime"
	"strings"
	"time"
)

// agentCopyScriptPrefix fails a script on any error and creates files as npm does.
const agentCopyScriptPrefix = "set -eu; umask 022\n"

// agentCopyPlatformCheck refuses containers whose programs differ from the default image's:
// the packages install another native binary for musl (Alpine) and for another processor.
func agentCopyPlatformCheck() string {
	machine := map[string]string{"amd64": "x86_64", "arm64": "aarch64"}[runtime.GOARCH]
	return fmt.Sprintf(`refuse() { echo "$1" >&2; exit %d; }
[ "$(uname -m)" = %q ] || refuse "another processor type"
for musl in /lib/ld-musl-*; do [ ! -e "$musl" ] || refuse "a musl image"; done
`, agentCopyNotForContainer, machine)
}

// npmAgentCopy copies npm packages whose files work on any glibc image. Packages that compile code
// for the image they are installed on (Gemini's node-pty) must not get one.
func npmAgentCopy(info agentCommandInfo) (agentCopySpec, bool) {
	if len(info.portablePackages) == 0 {
		return agentCopySpec{}, false
	}
	names := make([]string, 0, len(info.portablePackages))
	for _, pkg := range info.portablePackages {
		names = append(names, pkg[:strings.LastIndex(pkg, "@")])
	}
	packages := strings.Join(names, " ")

	prepare := agentCopyScriptPrefix + `export HOME=/tmp/home NPM_CONFIG_PREFIX=/tmp/agent NPM_CONFIG_CACHE=/tmp/npm PATH="/tmp/agent/bin:$PATH"
mkdir -p "$HOME" /tmp/agent
{ ` + info.installCmd + "\n} >&2\n" +
		"{ " + agentInstalledCheckScript(info) + "; } >&2 || { echo 'the installed agent failed its version check' >&2; exit 1; }\n" +
		"tar -c -C /tmp/agent bin lib/node_modules\n"

	// npm decides where global packages go, as in the ordinary install. That install also adds Node
	// to an image without a recent one, which takes far longer than a copy saves.
	npmRoot := fmt.Sprintf(`root="$(npm root -g </dev/null)"
case "$root" in /*/lib/node_modules) ;; *) echo "an unusual npm folder" >&2; exit %d ;; esac
`, agentCopyNotForContainer)
	check := agentCopyScriptPrefix + agentCopyPlatformCheck() +
		`major="$(node -p 'process.versions.node.split(".")[0]' </dev/null 2>/dev/null || echo 0)"
[ "$major" -ge 22 ] && command -v npm >/dev/null || refuse "no Node 22 with npm"
` + npmRoot
	receive := agentCopyScriptPrefix + npmRoot + `mkdir -p "$root"
rm -rf "$root"/.sam-agent-copy.*
staging="$(mktemp -d "$root/.sam-agent-copy.XXXXXX")"
trap 'rm -rf "$staging"' EXIT
tar -x -o -f - -C "$staging"
cat >/dev/null
trap - EXIT
echo "$staging"
`

	// Like npm, replace an older version of these packages, and leave a command that belongs to
	// something else alone: then nothing is changed and the ordinary install decides.
	activate := agentCopyScriptPrefix + `staging="$1"; root="$(dirname "$staging")"; bin="$root/../../bin"
trap 'rm -rf "$staging"' EXIT
mkdir -p "$bin"
for link in "$staging"/bin/*; do
  name="$(basename "$link")"
  [ -e "$bin/$name" ] || [ -L "$bin/$name" ] || continue
  owner="$(readlink "$bin/$name" || true)"
  for package in ` + packages + `; do
    case "$owner" in "../lib/node_modules/$package/"*) continue 2 ;; esac
  done
  echo "$name belongs to something else" >&2; exit 1
done
for package in ` + packages + `; do
  mkdir -p "$(dirname "$root/$package")"
  rm -rf "$root/$package"
  mv "$staging/lib/node_modules/$package" "$root/$package"
done
for link in "$staging"/bin/*; do ln -sfn "$(readlink "$link")" "$bin/$(basename "$link")"; done
`
	return agentCopySpec{agent: info.command, prepare: prepare, check: check, receive: receive, activate: activate}, true
}

// codexRuntimeCopy copies SAM's Codex runtime. The caller's check still compares every file with
// the pinned hashes, in the container, before the runtime starts.
func codexRuntimeCopy(controlPlaneURL string, budget, killGrace time.Duration) (agentCopySpec, error) {
	install, err := codexRuntimeInstallScript(controlPlaneURL, budget, killGrace)
	if err != nil {
		return agentCopySpec{}, err
	}
	parent, name := "/opt", strings.TrimPrefix(codexC2ReleaseRoot, "/opt/")
	prepare := agentCopyScriptPrefix + "{ " + install + "\n} >&2\n( " + codexC2CandidateCheck + " ) >&2\n" +
		"tar -c -C " + parent + " " + name + "\n"
	// The installer handles an earlier runtime; the copy serves only containers without one. The
	// folder must be root's own, or another user of the container could replace the runtime.
	check := agentCopyScriptPrefix + agentCopyPlatformCheck() + `parent=` + parent + `
[ ! -e "$parent/` + name + `" ] && [ ! -L "$parent/` + name + `" ] || refuse "another runtime is installed"
mkdir -p "$parent"
[ ! -L "$parent" ] && open="$(find / "$parent" -maxdepth 0 \( ! -user 0 -o -perm /022 \))" && [ -z "$open" ] || refuse "an unprotected $parent"
`
	receive := agentCopyScriptPrefix + `parent=` + parent + `
rm -rf "$parent"/.sam-agent-copy.*
staging="$(mktemp -d "$parent/.sam-agent-copy.XXXXXX")"
trap 'rm -rf "$staging"' EXIT
tar -x -o -f - -C "$staging"
cat >/dev/null
trap - EXIT
echo "$staging"
`
	activate := agentCopyScriptPrefix + `trap 'rm -rf "$1"' EXIT
[ ! -e "` + codexC2ReleaseRoot + `" ]
mv "$1/` + name + `" "` + codexC2ReleaseRoot + `"
`
	return agentCopySpec{agent: "sam-codex-runtime", prepare: prepare, check: check, receive: receive, activate: activate}, nil
}
