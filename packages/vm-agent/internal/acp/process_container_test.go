package acp

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Run real processes and production /proc scripts in this namespace, refusing
// legacy broad pkill so regressions cannot kill the test runner or live agent.
func installProcessDockerTransport(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	script := `#!/usr/bin/python3
import os, sys
args=sys.argv[1:]
assert args.pop(0)=='exec'
env=dict(os.environ)
while args and args[0].startswith('-'):
 flag=args.pop(0)
 if flag in ('-u','-w'): args.pop(0)
 elif flag=='-e':
  key,value=args.pop(0).split('=',1); env[key]=value
 elif flag=='--env-file':
  for line in open(args.pop(0)):
   key,value=line.rstrip('\n').split('=',1); env[key]=value
 elif flag!='-i': raise Exception(flag)
assert args.pop(0)=='test-container'
if args[0]=='pkill': sys.exit(1)
if 'sam-process-capabilities' in args and env.get('SAM_TEST_CAP_FAIL_ONCE_FILE'):
 once=env['SAM_TEST_CAP_FAIL_ONCE_FILE']
 if not os.path.exists(once):
  open(once,'w').close(); sys.exit(1)
if 'sam-process-capabilities' in args and env.get('SAM_TEST_CAP_PROBE_FILE'):
 with open(env['SAM_TEST_CAP_PROBE_FILE'],'a') as counter: counter.write('probe\n')
if env.get('SAM_TEST_DOCKER_PROC_ROOT') and 'sam-process-snapshot' in args:
 args=[arg.replace('/proc/',env['SAM_TEST_DOCKER_PROC_ROOT']+'/') for arg in args]
if args[0]=='setsid' and env.get('SAM_TEST_DOCKER_MODE'):
 open(env['SAM_TEST_DOCKER_PID_FILE'],'w').write(str(os.getpid()))
 mode=env['SAM_TEST_DOCKER_MODE']
 if mode=='malformed': print('invalid ownership header',flush=True)
 if mode=='eof': os.close(1)
 os.execvpe('sleep',['sleep','60'],env)
os.execvpe(args[0],args,env)
`
	if err := writeExecFixture(filepath.Join(dir, "docker"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
}

func startCleanupFixture(t *testing.T, script string) *AgentProcess {
	t.Helper()
	p, err := StartProcess(ProcessConfig{DockerExecutable: testDockerExecutable(t), ContainerID: "test-container", AcpCommand: "sh", AcpArgs: []string{"-c", script}, StopGracePeriod: 50 * time.Millisecond, StopTimeout: 3 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.Stop() })
	return p
}

func TestContainerStopPreservesPeerAndKillsOwnedOrphan(t *testing.T) {
	for _, mode := range []string{"full", "setsid-missing", "setsid-no-wait", "grep-missing", "tr-missing", "setsid-and-grep-missing"} {
		t.Run(mode, func(t *testing.T) {
			installProcessDockerTransport(t)
			installLimitedContainerTools(t, mode)
			assertContainerStopPreservesPeer(t)
		})
	}
}

func installLimitedContainerTools(t *testing.T, mode string) {
	t.Helper()
	dir := t.TempDir()
	tools := map[string]string{}
	if strings.Contains(mode, "setsid") {
		tools["setsid"] = "#!/bin/sh\nexit 127\n"
	}
	if mode == "setsid-no-wait" {
		tools["setsid"] = "#!/bin/sh\n[ \"$1\" != --wait ] || exit 1\nexec /usr/bin/setsid \"$@\"\n"
	}
	if strings.Contains(mode, "grep") {
		tools["grep"] = "#!/bin/sh\nexit 127\n"
	}
	if mode == "tr-missing" {
		tools["tr"] = "#!/bin/sh\nexit 127\n"
	}
	for name, script := range tools {
		if err := writeExecFixture(filepath.Join(dir, name), []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
}

func assertContainerStopPreservesPeer(t *testing.T) {
	t.Helper()
	probeFile := filepath.Join(t.TempDir(), "probes")
	t.Setenv("SAM_TEST_CAP_PROBE_FILE", probeFile)
	// Clear env and ignore TERM: capture ancestry before the parent exits.
	owner := startCleanupFixture(t, `env -i PATH=/usr/bin:/bin sh -c 'trap "" TERM; echo $$; while :; do sleep 1; done' & child=$!; read request; wait "$child"`)
	if owner.containerRootPID <= 1 {
		t.Fatal("launch root not captured")
	}
	scanner := bufio.NewScanner(owner.Stdout())
	if !scanner.Scan() {
		t.Fatal("owner child did not become ready")
	}
	child, err := strconv.Atoi(scanner.Text())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Kill(child, syscall.SIGKILL) })
	peer := startCleanupFixture(t, `echo ready; while read request; do echo "peer:$request"; done`)
	if owner.containerOwner == peer.containerOwner {
		t.Fatal("two launches shared an ownership marker")
	}
	peerOutput := bufio.NewScanner(peer.Stdout())
	if !peerOutput.Scan() || peerOutput.Text() != "ready" {
		t.Fatal("peer not ready")
	}
	if err := owner.Stop(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", child)); err != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", child)); err == nil {
		t.Fatal("owned TERM-resistant orphan leaked")
	}
	if _, err := fmt.Fprintln(peer.Stdin(), "still-running"); err != nil {
		t.Fatal(err)
	}
	if !peerOutput.Scan() || peerOutput.Text() != "peer:still-running" {
		t.Fatal("same-type peer was stopped")
	}
	replacement := startCleanupFixture(t, `echo replacement; read request`)
	out := bufio.NewScanner(replacement.Stdout())
	if !out.Scan() {
		t.Fatal("replacement not ready")
	}
	if err := replacement.Stop(); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintln(peer.Stdin(), "after-restart"); err != nil {
		t.Fatal(err)
	}
	if !peerOutput.Scan() || peerOutput.Text() != "peer:after-restart" {
		t.Fatal("peer lost after restart")
	}
	probes, err := os.ReadFile(probeFile)
	if err != nil || string(probes) != "probe\n" {
		t.Fatalf("capabilities were not cached once per container: %q, %v", probes, err)
	}
}

func TestContainerCleanupRejectsReusedPID(t *testing.T) {
	cmd := exec.Command("sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	output, err := exec.Command("sh", "-c", containerSignalScript, "sam-signal", "KILL", strconv.Itoa(cmd.Process.Pid), "0").CombinedOutput()
	if err != nil {
		t.Fatalf("signal: %v %s", err, output)
	}
	if err := syscall.Kill(cmd.Process.Pid, 0); err != nil {
		t.Fatal("reused PID was signalled")
	}
}

func TestContainerCleanupWithoutOwnershipNeverUsesCommandPatterns(t *testing.T) {
	installProcessDockerTransport(t)
	p := &AgentProcess{containerID: "test-container", agentType: "sh"}
	if err := p.killContainerProcesses(syscall.SIGTERM); err == nil {
		t.Fatal("missing ownership must fail visibly")
	}
}

func TestContainerLaunchOwnershipOverridesProfileEnv(t *testing.T) {
	installProcessDockerTransport(t)
	p, err := StartProcess(ProcessConfig{DockerExecutable: testDockerExecutable(t), ContainerID: "test-container", AcpCommand: "sh", AcpArgs: []string{"-c", `printf '%s\n' "$SAM_ACP_PROCESS_OWNER"`}, EnvVars: []string{"SAM_ACP_PROCESS_OWNER=profile-collision"}, StopGracePeriod: 50 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	out := bufio.NewScanner(p.Stdout())
	if !out.Scan() {
		t.Fatal("missing marker")
	}
	if len(out.Text()) != 32 {
		t.Fatalf("invalid per-launch marker: %q", out.Text())
	}
	if err := p.Wait(); err != nil {
		t.Fatal(err)
	}
}

func TestContainerCleanupFindsOrphanAfterParentExit(t *testing.T) {
	for _, command := range []string{
		`sh -c 'echo $$; exec sleep 60' & exit 0`,
		`env -i PATH=/usr/bin:/bin sh -c 'echo $$; exec sleep 60' & exit 0`,
	} {
		t.Run(command, func(t *testing.T) {
			installProcessDockerTransport(t)
			owner := startCleanupFixture(t, command)
			out := bufio.NewScanner(owner.Stdout())
			if !out.Scan() {
				t.Fatal("child not ready")
			}
			pid, err := strconv.Atoi(out.Text())
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
			_ = owner.Wait()
			if err := owner.Stop(); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid)); err == nil {
				t.Fatal("orphan survived adapter exit and cleanup")
			}
		})
	}
}

func TestContainerCleanupRejectsUnprovenSessionContinuity(t *testing.T) {
	for _, snapshot := range []string{
		"4242 1 999 0 1234\n",                       // Extinct SID recycled, replacement leader also gone.
		"1234 1 222 0 1234\n4242 1234 999 0 1234\n", // Recycled live leader.
	} {
		t.Run(snapshot, func(t *testing.T) {
			dir := t.TempDir()
			if err := writeExecFixture(filepath.Join(dir, "docker"), []byte("#!/bin/sh\nprintf '%s' '"+snapshot+"'\n"), 0755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
			p := &AgentProcess{containerID: "test-container", dockerExecutable: filepath.Join(dir, "docker"), containerOwner: "owner", containerSessionID: 1234, containerSessionStart: "111"}
			if err := p.captureContainerProcesses(); err != nil {
				t.Fatal(err)
			}
			if len(p.containerTargets) != 0 {
				t.Fatalf("unrelated replacement session adopted: %v", p.containerTargets)
			}
		})
	}
}

func TestContainerLaunchFailureCleansOnlyItsProcess(t *testing.T) {
	for _, mode := range []string{"malformed", "eof", "timeout"} {
		t.Run(mode, func(t *testing.T) {
			installProcessDockerTransport(t)
			peer := startCleanupFixture(t, `echo ready; while read request; do echo "peer:$request"; done`)
			out := bufio.NewScanner(peer.Stdout())
			if !out.Scan() {
				t.Fatal("peer not ready")
			}
			pidFile := filepath.Join(t.TempDir(), "pid")
			t.Setenv("SAM_TEST_DOCKER_PID_FILE", pidFile)
			t.Setenv("SAM_TEST_DOCKER_MODE", mode)
			started := time.Now()
			p, err := StartProcess(ProcessConfig{DockerExecutable: testDockerExecutable(t), ContainerID: "test-container", AcpCommand: "sh", ContainerSignalTimeout: 200 * time.Millisecond, StopGracePeriod: 50 * time.Millisecond, StopTimeout: time.Second})
			if err == nil {
				_ = p.Stop()
				t.Fatal("invalid handshake accepted")
			}
			if time.Since(started) > 3*time.Second {
				t.Fatal("startup failure cleanup exceeded bound")
			}
			pidText, readErr := os.ReadFile(pidFile)
			if readErr != nil {
				t.Fatal(readErr)
			}
			pid, parseErr := strconv.Atoi(string(pidText))
			if parseErr != nil {
				t.Fatal(parseErr)
			}
			if _, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid)); err == nil {
				_ = syscall.Kill(pid, syscall.SIGKILL)
				t.Fatal("failed startup leaked process")
			}
			if _, err := fmt.Fprintln(peer.Stdin(), "survived-startup-failure"); err != nil {
				t.Fatal(err)
			}
			if !out.Scan() || out.Text() != "peer:survived-startup-failure" {
				t.Fatal("peer lost during startup failure")
			}
		})
	}
}

func TestContainerLaunchPreservesBufferedACPOutputAndExitStatus(t *testing.T) {
	installProcessDockerTransport(t)
	p := startCleanupFixture(t, `printf '{"jsonrpc":"2.0","id":1,"result":{}}\n'; exit 23`)
	out := bufio.NewScanner(p.Stdout())
	if !out.Scan() || out.Text() != `{"jsonrpc":"2.0","id":1,"result":{}}` {
		t.Fatal("readiness header lost or contaminated ACP output")
	}
	if err := p.Wait(); err == nil {
		t.Fatal("adapter exit failure was lost")
	}
	if p.cmd.ProcessState.ExitCode() != 23 {
		t.Fatalf("adapter exit status=%d", p.cmd.ProcessState.ExitCode())
	}
}

func testDockerExecutable(t *testing.T) string {
	t.Helper()
	path, err := exec.LookPath("docker")
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func TestContainerLaunchRejectsRelativeHostDockerPath(t *testing.T) {
	if _, err := StartProcess(ProcessConfig{DockerExecutable: "docker", ContainerID: "test-container", AcpCommand: "sh"}); err == nil {
		t.Fatal("relative Docker path would reintroduce privileged PATH lookup")
	}
}

// Exercise the production capture entry point with 2,001 Linux-style process
// records and 8 MiB of environments, without exhausting this host's PID quota.
func TestContainerSnapshotOuterLimit(t *testing.T) {
	installProcessDockerTransport(t)
	root := t.TempDir()
	const processCount = 2001
	owner := "outer-limit-owner"
	stat, err := os.ReadFile("/proc/self/stat")
	if err != nil {
		t.Fatal(err)
	}
	rest := string(stat[strings.LastIndex(string(stat), ") ")+2:])
	for i := 0; i < processCount; i++ {
		pid := strconv.Itoa(100000 + i)
		dir := filepath.Join(root, pid)
		if err := os.Mkdir(dir, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "stat"), []byte(pid+" (fixture) "+rest), 0600); err != nil {
			t.Fatal(err)
		}
		env := "FILLER=" + strings.Repeat("x", 4096) + "\x00" + containerOwnerEnv + "=" + owner + "\x00"
		if err := os.WriteFile(filepath.Join(dir, "environ"), []byte(env), 0600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("SAM_TEST_DOCKER_PROC_ROOT", root)
	p := &AgentProcess{containerID: "test-container", dockerExecutable: testDockerExecutable(t), containerOwner: owner, containerMarkerScan: true}
	started := time.Now()
	if err := p.captureContainerProcesses(); err != nil {
		t.Fatal(err)
	}
	elapsed := time.Since(started)
	if len(p.containerTargets) != processCount {
		t.Fatalf("captured %d of %d", len(p.containerTargets), processCount)
	}
	if elapsed >= DefaultContainerSignalTimeout {
		t.Fatalf("snapshot exceeded %s: %s", DefaultContainerSignalTimeout, elapsed)
	}
	t.Logf("%d processes / 8 MiB environments captured in %s (budget %s)", processCount, elapsed, DefaultContainerSignalTimeout)
}

func TestContainerCapabilityProbeRetriesAfterTransientFailure(t *testing.T) {
	installProcessDockerTransport(t)
	t.Setenv("SAM_TEST_CAP_FAIL_ONCE_FILE", filepath.Join(t.TempDir(), "failed-once"))
	first := startCleanupFixture(t, `echo ready; read request`)
	out := bufio.NewScanner(first.Stdout())
	if !out.Scan() || out.Text() != "ready" {
		t.Fatal("transient probe failure blocked adapter launch")
	}
	if !first.containerCleanupUnavailable {
		t.Fatal("test did not exercise failed probe")
	}
	if err := first.Stop(); err == nil {
		t.Fatal("missing ownership cleanup must be visible")
	}
	// Same container ID and transport: a failed probe must not poison its cache.
	second := startCleanupFixture(t, `echo ready; read request`)
	out = bufio.NewScanner(second.Stdout())
	if !out.Scan() || out.Text() != "ready" || second.containerRootPID <= 1 || second.containerCleanupUnavailable {
		t.Fatal("transient failure remained cached")
	}
	if err := second.Stop(); err != nil {
		t.Fatal(err)
	}
}

func TestContainerBatchScanRejectsIdentityReplacement(t *testing.T) {
	for _, phase := range []string{"snapshot", "supervisor"} {
		t.Run(phase, func(t *testing.T) {
			installProcessDockerTransport(t)
			root, newStat := installReplacementIdentityFixture(t)
			assertContainerReplacementRejected(t, phase, root)
			changed, err := os.ReadFile(filepath.Join(root, "4242", "stat"))
			if err != nil || string(changed) != newStat {
				t.Fatal("identity replacement fixture did not run")
			}
		})
	}
}

func installReplacementIdentityFixture(t *testing.T) (string, string) {
	t.Helper()
	root := t.TempDir()
	proc := filepath.Join(root, "4242")
	if err := os.Mkdir(proc, 0755); err != nil {
		t.Fatal(err)
	}
	stat, err := os.ReadFile("/proc/self/stat")
	if err != nil {
		t.Fatal(err)
	}
	fields := strings.Fields(string(stat[strings.LastIndex(string(stat), ") ")+2:]))
	fields[1], fields[3], fields[19] = "1", "4242", "111"
	oldStat := "4242 (fixture) " + strings.Join(fields, " ") + "\n"
	fields[19] = "999"
	newStat := "4242 (fixture) " + strings.Join(fields, " ") + "\n"
	if err := os.WriteFile(filepath.Join(proc, "stat"), []byte(oldStat), 0600); err != nil {
		t.Fatal(err)
	}
	replacement := filepath.Join(root, "replacement")
	if err := os.WriteFile(replacement, []byte(newStat), 0600); err != nil {
		t.Fatal(err)
	}
	// Deterministically replace the marked process identity during the batch
	// marker query, after its proof was obtained but before signaling.
	toolDir := t.TempDir()
	grep := "#!/bin/sh\ncp '" + replacement + "' '" + filepath.Join(proc, "stat") + "'\nprintf '%s\\n' '" + filepath.Join(proc, "environ") + "'\n"
	if err := writeExecFixture(filepath.Join(toolDir, "grep"), []byte(grep), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", toolDir+":"+os.Getenv("PATH"))
	return root, newStat
}

func assertContainerReplacementRejected(t *testing.T, phase, root string) {
	t.Helper()
	if phase == "snapshot" {
		t.Setenv("SAM_TEST_DOCKER_PROC_ROOT", root)
		p := &AgentProcess{containerID: "test-container", dockerExecutable: testDockerExecutable(t), containerOwner: "owner", containerMarkerScan: true}
		if err := p.captureContainerProcesses(); err != nil {
			t.Fatal(err)
		}
		if p.containerTargets[4242] != "111" {
			t.Fatalf("marker attached to replacement identity: %v", p.containerTargets)
		}
	} else {
		begin := strings.Index(containerSessionLaunchScript, "signal_identity() {")
		if begin < 0 {
			begin = strings.Index(containerSessionLaunchScript, "signal_owned() {")
		}
		end := strings.Index(containerSessionLaunchScript, "\ncleanup() {")
		helpers := strings.ReplaceAll(containerSessionLaunchScript[begin:end], "/proc/", root+"/")
		// Replace only the signal boundary, so a regression reports a signal
		// instead of touching a real process with a coincidentally matching PID.
		script := "private_session=false; marker_scan=true; ancestor_pids=' '; SAM_ACP_PROCESS_OWNER=owner; kill() { printf 'UNEXPECTED SIGNAL\\n'; };\n" + helpers + "\nsignal_owned KILL\n"
		output, err := exec.Command("sh", "-c", script).CombinedOutput()
		if err != nil || len(output) != 0 {
			t.Fatalf("replacement identity was signalled: %q %v", output, err)
		}
	}

}

func TestContainerCapabilityProbeUsesLaunchPath(t *testing.T) {
	installProcessDockerTransport(t)
	defaultPath := os.Getenv("PATH")
	installLimitedContainerTools(t, "setsid-missing")
	launchPath := os.Getenv("PATH")
	// Only the launch environment omits setsid, not the Docker exec default.
	t.Setenv("PATH", defaultPath)
	p, err := StartProcess(ProcessConfig{DockerExecutable: testDockerExecutable(t), ContainerID: "test-container", AcpCommand: "sh", AcpArgs: []string{"-c", `echo ready; read request`}, EnvVars: []string{"PATH=" + launchPath}, StopGracePeriod: 50 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.Stop() })
	out := bufio.NewScanner(p.Stdout())
	if !out.Scan() || out.Text() != "ready" || p.containerRootPID <= 1 || p.containerSessionID != 0 {
		t.Fatal("probe did not use launch PATH")
	}
	if err := p.Stop(); err != nil {
		t.Fatal(err)
	}
}
