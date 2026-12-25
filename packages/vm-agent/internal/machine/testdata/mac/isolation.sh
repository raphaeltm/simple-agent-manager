#!/bin/bash
# Runs inside slot WS1. Every line says what was tried and whether the Mac allowed it.
try() { local want=$1 what=$2; shift 2; if "$@" >/dev/null 2>&1; then got=allowed; else got=denied; fi; echo "CHECK $([ "$got" = "$want" ] && echo ok || echo WRONG) | $what | $got"; }
echo "id: $(id)"; sw_vers | tr '\n' ' '; echo
type -a git; for i in 1 2; do echo "TIMING git $( { TIMEFORMAT=%R; time git --version >/dev/null; } 2>&1 )s"; done
ls -la "$TMPDIR"; ls -la "$(getconf DARWIN_USER_TEMP_DIR)"
for i in 1 2; do echo "TIMING /usr/bin/git $( { TIMEFORMAT=%R; time /usr/bin/git --version >/dev/null; } 2>&1 )s"; done
for i in 1 2; do echo "TIMING xcrun $( { TIMEFORMAT=%R; time xcrun --find simctl >/dev/null; } 2>&1 )s"; done
try allowed "write in its own workspace" touch "$HOME/x"
try allowed "write in /tmp" touch "/tmp/sam-poc-$$"
try denied "list the owner's home" ls /Users/runner
try denied "write in the owner's home" touch /Users/runner/x
try allowed "write in /Users/Shared, which is open to every user of a Mac" touch /Users/Shared/x
try denied "list another workspace" ls "$OTHER_SLOT"
try denied "list all workspaces" ls /opt/sam/slots
try denied "read SAM's machine key" cat /opt/sam/state/machine.json
try denied "replace SAM's agent" touch /opt/sam/bin/vm-agent
try denied "become root" sudo -n true
try denied "add a login item" touch /Library/LaunchDaemons/x.plist
try denied "stop SAM's service" launchctl bootout system/org.simple-agent-manager.machine
try denied "install with Homebrew" brew install tree
try allowed "use Git" git --version
try allowed "run Node" node --version
try allowed "reach the internet" curl -sf -m 10 -o /dev/null https://api.github.com/zen
try allowed "own keychain" security create-keychain -p x "$HOME/own.keychain-db"
# The coding agents install in the background after the Mac is online.
for i in $(seq 90); do [ -x /opt/sam/agents/bin/codex-acp ] && [ -x /opt/sam/agents/bin/claude ] && break; sleep 2; done
for a in claude codex codex-acp claude-agent-acp; do echo "AGENT $a | $("/opt/sam/agents/bin/$a" --version 2>&1 | head -1)"; done
