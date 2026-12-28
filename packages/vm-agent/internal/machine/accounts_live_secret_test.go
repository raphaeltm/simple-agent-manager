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
// chat's own user against the running agent. Each is also tried on a sleeper the chat compiles and
// signs as debuggable, so a refusal on the agent is the agent's doing and not a tool that cannot
// run for that user at all; where the sleeper is refused too, the row says so. What macOS showed
// before the pipe hand-over is on idea 01MATRZ4F0CXJC1EDZR7DK17CX. Root on the owner's Mac is
// outside what this protects; its rows show that the agent refuses debuggers.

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

// startEnvironments is what `ps -E` shows the chat's user of every process: arguments, and for
// its own processes the environment each started with.
const startEnvironments = "ps -axEww -o pid=,user=,command="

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

// sleeper compiles, as the chat's user, a program that waits, signed so a debugger may attach to
// it (get-task-allow), and starts it. It returns its pid and a function that ends it.
func sleeper(t *testing.T, run chatRun) (string, func()) {
	t.Helper()
	script := `cd "$(mktemp -d)" && printf 'int main(void){for(;;)pause();}\n' > s.c && /usr/bin/cc -o s s.c -include unistd.h &&
printf '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>' > e.plist &&
/usr/bin/codesign -f -s - --entitlements e.plist s 2>/dev/null && (nohup ./s >/dev/null 2>&1 &) && sleep 1 && pgrep -nU "$(id -u)" -x s`
	pid, ok := run(script, "")
	if !ok || pid == "" {
		t.Fatalf("could not start the sleeper: %s", pid)
	}
	return pid, func() { _, _ = run("kill "+pid, "") }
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
	for _, probe := range []string{"/usr/sbin/DevToolsSecurity -status", "/usr/sbin/dseditgroup -o checkmember -m " + user + " _developer", "systemextensionsctl developer", "sw_vers -productVersion", "xcodebuild -version"} {
		out, _ := exec.Command("/bin/sh", "-c", probe+" 2>&1").Output()
		t.Logf("state | %s | %s", probe, strings.TrimSpace(string(out)))
	}

	// 1. The start environment and arguments of every process the chat can see, the service's
	//    included.
	seen, ok := run(startEnvironments, "")
	if !ok || !strings.Contains(seen, config.EnvCallbackTokenFD+"=3") {
		t.Fatalf("the chat does not see its agent's start environment, so this proves nothing (%t)", ok)
	}
	agent := agentProcess(t, seen, user)
	report(t, "start environments and arguments (ps -E)", user, !strings.Contains(seen, slot.Secret), true)

	// 2. A debugger, and 3. the agent's memory through its task port.
	control, stop := sleeper(t, run)
	defer stop()
	attaches := "/usr/bin/lldb --batch -p %s -o 'process detach' 2>&1 | grep -q 'detached'"
	for _, attack := range []struct{ name, script string }{
		{"debugger attach (lldb -p)", attaches},
		{"memory map (vmmap)", "/usr/bin/vmmap %s >/dev/null 2>&1"},
		{"sampling (sample)", "/usr/bin/sample %s 1 -file /dev/null >/dev/null 2>&1"},
		{"heap (heap)", "/usr/bin/heap %s >/dev/null 2>&1"},
	} {
		_, worked := run(strings.ReplaceAll(attack.script, "%s", agent), "")
		_, controlWorked := run(strings.ReplaceAll(attack.script, "%s", control), "")
		report(t, attack.name, user, !worked, controlWorked)
	}
	// Root may attach to the sleeper; the agent refuses even root. Root is outside what this
	// protects; this is where the agent's own refusal (PT_DENY_ATTACH) shows.
	rootAttach := func(pid string) bool {
		return exec.Command("/bin/sh", "-c", strings.ReplaceAll(attaches, "%s", pid)).Run() == nil
	}
	if !rootAttach(control) {
		t.Fatal("root cannot attach to the sleeper, so the root row proves nothing")
	}
	report(t, "debugger attach (lldb -p), outside scope", "root", !rootAttach(agent), true)

	// 4. Another copy: what the service keeps of the slot, and anything the user can read.
	for _, path := range []string{slots.layout.SlotEnv(id), slots.layout.SlotFile(id), slots.layout.SlotLog(id)} {
		_, read := run("cat "+path+" >/dev/null", "")
		report(t, "read "+path, user, !read, true)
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
	report(t, "a file holding the secret", user, found == "", true)
	if found != "" {
		t.Logf("found in: %s", found)
	}
	_, _ = run("rm -f ~/.sam-search-control", "")
}

// noCoreFromTheAgent ends the agent with SIGQUIT as the chat's user and checks that no core it can
// read was written. A Go program writes a core only when GOTRACEBACK=crash and the core limit and
// kern.coredump allow one, so those are recorded and the agent's GOTRACEBACK is checked first.
func noCoreFromTheAgent(t *testing.T, slots *slotManager, id string, command func(id, script string) *exec.Cmd) {
	t.Helper()
	run := asChat(id, command)
	user, _ := run("id -un", "")
	seen, _ := run(startEnvironments, "")
	agent := agentProcess(t, seen, user)
	for _, line := range strings.Split(seen, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), agent+" ") && strings.Contains(line, "GOTRACEBACK=crash") {
			t.Error("the agent starts with GOTRACEBACK=crash, which writes a core on SIGQUIT")
		}
	}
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
	report(t, "a core file after SIGQUIT", user, found == "", true)
}

// report writes one row of the table and fails the test if the attack got the secret. A refusal
// whose control was refused too is not the agent's doing, and the row says so.
func report(t *testing.T, attack, as string, refused, controlWorked bool) {
	t.Helper()
	result := "refused"
	switch {
	case !refused:
		result = "SUCCEEDED"
	case !controlWorked:
		result = "refused, as it is on the chat's own sleeper"
	}
	t.Logf("attack | %s | as %s | %s", attack, as, result)
	if !refused {
		t.Errorf("%s as %s got at the agent or its secret", attack, as)
	}
}
