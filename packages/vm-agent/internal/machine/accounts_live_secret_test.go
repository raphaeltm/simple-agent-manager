//go:build integration && darwin

package machine

import (
	"crypto/rand"
	"encoding/hex"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// These are the ways a chat could get at its own agent's slot secret on a Mac, each tried as the
// chat's own user against the running agent, next to a control that shows the same way works on a
// process of that user, so a refusal is the agent's doing and not a tool that cannot run at all.
// What macOS showed before the pipe hand-over is on idea 01MATRZ4F0CXJC1EDZR7DK17CX. Root on the
// owner's Mac is outside what this protects; its row is there for completeness.

// chatRun runs a script as the chat's user, optionally with input, and says whether it succeeded.
type chatRun func(script, input string) (string, bool)

func asChat(id string, command func(id, script string) *exec.Cmd) chatRun {
	return func(script, input string) (string, bool) {
		cmd := command(id, script)
		if input != "" {
			cmd.Stdin = strings.NewReader(input)
		}
		out, err := cmd.CombinedOutput()
		return strings.TrimSpace(string(out)), err == nil
	}
}

// agentProcess is the pid of the slot's agent among the chat user's processes: the one whose start
// environment names the hand-over descriptor.
func agentProcess(t *testing.T, seen, user string) string {
	t.Helper()
	for _, line := range strings.Split(seen, "\n") {
		fields := strings.Fields(line)
		if len(fields) > 2 && fields[1] == user && strings.Contains(line, config.EnvCallbackTokenFD+"=3") {
			return fields[0]
		}
	}
	t.Fatalf("no agent of %s among:\n%s", user, seen)
	return ""
}

func secretIsKeptFromTheChat(t *testing.T, slots *slotManager, id string, command func(id, script string) *exec.Cmd) {
	t.Helper()
	slot := slots.get(id)
	if slot == nil || slot.Secret == "" || !slot.SecretShielded {
		t.Fatalf("%s: no shielded slot secret to look for", id)
	}
	run := asChat(id, command)
	user, _ := run("id -un", "")
	// The Mac as the install and Xcode left it: these loosen who may attach to a process.
	for _, probe := range []string{"/usr/sbin/DevToolsSecurity -status", "/usr/sbin/dseditgroup -o checkmember -m " + user + " _developer", "systemextensionsctl developer"} {
		out, _ := exec.Command("/bin/sh", "-c", probe+" 2>&1").Output()
		t.Logf("state | %s | %s", probe, strings.TrimSpace(string(out)))
	}

	// 1. The start environment and arguments of every process the chat can see, the service's
	//    included.
	seen, ok := run("ps -axeww -o pid=,user=,command=", "")
	if !ok || !strings.Contains(seen, config.EnvCallbackTokenFD+"=3") {
		t.Fatalf("the chat does not see its agent's start environment, so this proves nothing (%t)", ok)
	}
	agent := agentProcess(t, seen, user)
	report(t, "start environment and arguments (ps -axeww)", user, !strings.Contains(seen, slot.Secret))

	// 2. A debugger, and 3. the agent's memory through its task port, each with its control.
	own := "sleep 120 & own=$!; sleep 1; "
	for _, attack := range []struct{ name, script string }{
		{"debugger attach (lldb -p)", "/usr/bin/lldb --batch -p %s -o 'process detach' 2>&1 | grep -q 'detached'"},
		{"memory map (vmmap)", "/usr/bin/vmmap %s >/dev/null 2>&1"},
		{"sampling (sample)", "/usr/bin/sample %s 1 -file /dev/null >/dev/null 2>&1"},
		{"heap (heap)", "/usr/bin/heap %s >/dev/null 2>&1"},
	} {
		_, worked := run(strings.ReplaceAll(attack.script, "%s", agent), "")
		_, control := run(own+strings.ReplaceAll(attack.script, "%s", "$own")+"; r=$?; kill $own; exit $r", "")
		t.Logf("control | %s on the chat's own process | %s", attack.name, map[bool]string{true: "works", false: "refused for this user anyway"}[control])
		report(t, attack.name, user, !worked)
	}
	attached, _ := exec.Command("/usr/bin/lldb", "--batch", "-p", agent, "-o", "process detach").CombinedOutput()
	report(t, "debugger attach (lldb -p), outside scope", "root", !strings.Contains(string(attached), "detached"))

	// 4. Another copy: what the service keeps of the slot, and anything the user can read.
	for _, path := range []string{slots.layout.SlotEnv(id), slots.layout.SlotFile(id), slots.layout.SlotLog(id)} {
		_, read := run("cat "+path+" >/dev/null", "")
		report(t, "read "+path, user, !read)
	}
	marker := make([]byte, 16)
	_, _ = rand.Read(marker)
	places := "~ .. /tmp /private/tmp /Users/Shared /Library/LaunchDaemons " + slots.layout.Root +
		` "$(getconf DARWIN_USER_TEMP_DIR)" "$(getconf DARWIN_USER_CACHE_DIR)"`
	search := "grep -rlsF -f /dev/stdin " + places + " 2>/dev/null"
	if _, ok := run("echo "+hex.EncodeToString(marker)+" > ~/.sam-search-control", ""); !ok {
		t.Fatal("could not write the search control")
	}
	if found, _ := run(search, hex.EncodeToString(marker)); !strings.Contains(found, ".sam-search-control") {
		t.Fatalf("the file search finds nothing, so it proves nothing: %q", found)
	}
	found, _ := run(search, slot.Secret)
	report(t, "a file holding the secret", user, found == "")
	if found != "" {
		t.Logf("found in: %s", found)
	}
	_, _ = run("rm -f ~/.sam-search-control", "")
}

// noCopyInADump makes the chat's user end its agent with SIGQUIT, which asks for a core, and
// looks for one it can read. The agent comes back after.
func noCopyInADump(t *testing.T, slots *slotManager, id string, command func(id, script string) *exec.Cmd) {
	t.Helper()
	run := asChat(id, command)
	user, _ := run("id -un", "")
	seen, _ := run("ps -axeww -o pid=,user=,command=", "")
	agent := agentProcess(t, seen, user)
	for _, probe := range []string{"sysctl -n kern.coredump kern.corefile", "ls -ld /cores", "ls /cores"} {
		out, _ := exec.Command("/bin/sh", "-c", probe+" 2>&1").Output()
		t.Logf("state | %s | %s", probe, strings.TrimSpace(string(out)))
	}
	if _, ok := run("kill -QUIT "+agent, ""); !ok {
		t.Fatal("the chat could not signal its own agent, so this proves nothing")
	}
	within(t, 30*time.Second, "the agent ends", func() bool {
		_, alive := run("kill -0 "+agent, "")
		return !alive
	})
	found, _ := run("grep -rlsF -f /dev/stdin /cores 2>/dev/null", slots.get(id).Secret)
	report(t, "a core file after SIGQUIT", user, found == "")
}

// report writes one row of the table and fails the test if the attack got the secret.
func report(t *testing.T, attack, as string, refused bool) {
	t.Helper()
	t.Logf("attack | %s | as %s | %s", attack, as, map[bool]string{true: "refused", false: "SUCCEEDED"}[refused])
	if !refused {
		t.Errorf("%s as %s got at the agent or its secret", attack, as)
	}
}
