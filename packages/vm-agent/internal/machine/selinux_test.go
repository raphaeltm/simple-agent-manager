package machine

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

func TestSELinuxFollowsTheDockerDaemon(t *testing.T) {
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte("#!/bin/sh\n[ \"$*\" = 'info --format {{json .SecurityOptions}}' ] || exit 3\n[ \"$SAM_TEST_DOCKER_FAIL\" != 1 ] || exit 1\nprintf '%s\\n' \"$SAM_TEST_DOCKER_INFO\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	for _, tc := range []struct {
		name, answer     string
		enabled, refused bool
	}{
		{"enabled", `["name=seccomp,profile=builtin","name=selinux","name=cgroupns"]`, true, false},
		{"SELinux without seccomp", `["name=selinux"]`, false, true},
		{"SELinux custom seccomp", `["name=selinux","name=seccomp,profile=custom"]`, false, true},
		{"SELinux unconfined seccomp", `["name=selinux","name=seccomp,profile=unconfined"]`, false, true},
		{"SELinux unknown seccomp", `["name=selinux","name=seccomp"]`, false, true},
		{"SELinux duplicate seccomp", `["name=selinux","name=seccomp,profile=builtin","name=seccomp,profile=builtin"]`, false, true},
		{"SELinux conflicting seccomp", `["name=selinux","name=seccomp,profile=builtin","name=seccomp,profile=custom"]`, false, true},
		{"Ubuntu", `["name=apparmor","name=seccomp,profile=builtin"]`, false, false},
		{"absent", `[]`, false, false},
		{"unrelated text", `["name=other,selinux=true"]`, false, false},
		{"unknown", `null`, false, true},
		{"malformed", `not JSON`, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("SAM_TEST_DOCKER_INFO", tc.answer)
			got, err := dockerUsesSELinux(context.Background())
			if got != tc.enabled || (err != nil) != tc.refused {
				t.Fatalf("enabled=%v err=%v", got, err)
			}
		})
	}
	t.Setenv("SAM_TEST_DOCKER_FAIL", "1")
	if _, err := dockerUsesSELinux(context.Background()); err == nil {
		t.Fatal("accepted an unreadable daemon")
	}
}

func TestSELinuxMountsRetainTheMachineBoundary(t *testing.T) {
	layout := Layout{Root: "/opt/sam"}
	plain := containerLauncher{layout: layout, innerProfile: appArmorProfile}
	confined := plain
	confined.selinux = true
	for name, args := range map[string][]string{"slot": confined.slotArgs(testSpec(layout)), "inner": confined.innerArgs(testSpec(layout), "s0:c12,c34"), "warm": confined.warmArgs("https://api.example.test")} {
		t.Run(name, func(t *testing.T) { assertSELinuxMountBoundary(t, layout, name, args) })
	}
	original := plain.slotArgs(testSpec(layout))
	unchanged := slices.Clone(original)
	if !reflect.DeepEqual(sharedSELinuxMounts(original, false), unchanged) {
		t.Error("non-SELinux arguments changed")
	}
	if got := values(confined.innerArgs(testSpec(layout), "s0:c12,c34"), "--security-opt"); !slices.Contains(got, "label=level:s0:c12,c34") {
		t.Errorf("inner lost its slot categories: %v", got)
	}
	for _, arg := range values(confined.slotArgs(testSpec(layout)), "--security-opt") {
		if strings.HasPrefix(arg, "label=level:") {
			t.Error("slot's random categories overwritten")
		}
	}
}

func assertSELinuxMountBoundary(t *testing.T, layout Layout, name string, args []string) {
	t.Helper()
	for _, mount := range values(args, "--volume") {
		assertSELinuxMount(t, layout, name, mount)
	}
	if !slices.Equal(values(args, "--cap-drop"), []string{"ALL"}) {
		t.Error("capability drop lost")
	}
	for _, option := range values(args, "--security-opt") {
		if strings.Contains(option, "label=disable") || (strings.Contains(option, "label=type:") && (name == "warm" || option != "label=type:container_userns_t")) {
			t.Errorf("confinement weakened: %s", option)
		}
	}
	if name == "inner" {
		if !slices.Contains(values(args, "--security-opt"), "label=type:container_userns_t") {
			t.Error("rootless Docker lost its confined user-namespace type")
		}
		if !slices.Equal(values(args, "--cap-add"), []string{"SETUID", "SETGID"}) {
			t.Error("rootless Docker's kernel capability bound changed")
		}
	}
}

func assertSELinuxMount(t *testing.T, layout Layout, name, mount string) {
	t.Helper()
	parts := strings.Split(mount, ":")
	if len(parts) != 3 || !slices.Contains(strings.Split(parts[2], ","), "z") {
		t.Fatalf("shared label missing: %s", mount)
	}
	source := parts[0]
	allowed := []string{layout.containerBinary(), layout.warmBinary(), layout.Node(), layout.Agents(), layout.Run(), layout.Docker(), layout.SlotDir("01WS"), filepath.Join(layout.Docker(), "cli-plugins"), "/opt/sam-codex-c2"}
	if !slices.Contains(allowed, source) {
		t.Errorf("relabels an unlisted source: %s", source)
	}
	writable := source == layout.SlotDir("01WS") || (name == "warm" && (source == layout.Agents() || source == "/opt/sam-codex-c2"))
	if slices.Contains(strings.Split(parts[2], ","), "ro") == writable {
		t.Errorf("changed mount write permission: %s", mount)
	}
}

func TestSELinuxOnlyAcceptsPrivateSlotCategories(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("SELinux context parser is Linux-specific")
	}
	for _, level := range []string{"s0:c12,c34", "s0:c56,c78"} {
		got, err := validatedSlotLevel("system_u:system_r:container_t:" + level)
		if err != nil || got != level {
			t.Fatalf("%s: %q %v", level, got, err)
		}
	}
	for _, label := range []string{"", "system_u:system_r:container_t:s0", "system_u:system_r:container_t:s0:c1,c1", "system_u:system_r:container_t:s0:c1,c1024", "system_u:system_r:container_t:s0:c1,c2 --privileged", "system_u:system_r:container_t:s0:c1,c2:extra", "system_u:system_r:container_t:s0:c-1,c2"} {
		if got, err := validatedSlotLevel(label); err == nil || got != "" {
			t.Errorf("accepted %q as %q", label, got)
		}
	}
}

type observedListener struct {
	net.Listener
	closed atomic.Bool
}

func (l *observedListener) Close() error { l.closed.Store(true); return l.Listener.Close() }

type socketTransition struct {
	t        *testing.T
	failure  string
	context  string
	writes   []string
	calls    int
	created  *observedListener
	sentinel error
}

func (f *socketTransition) current() (string, error) {
	if f.failure == "read" {
		return "", f.sentinel
	}
	return f.context, nil
}
func (f *socketTransition) set(next string) error {
	f.writes = append(f.writes, next)
	if (f.failure == "set" && next == "broker") || (f.failure == "restore" && next == "owner") {
		return f.sentinel
	}
	f.context = next
	return nil
}
func (f *socketTransition) listen(string, string) (net.Listener, error) {
	f.calls++
	if f.context != "broker" {
		f.t.Error("listener created without broker context")
	}
	if f.failure == "listen" {
		return nil, f.sentinel
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	f.created = &observedListener{Listener: l}
	return f.created, nil
}

func TestSELinuxSocketContextTransitions(t *testing.T) {
	for _, failure := range []string{"", "read", "set", "listen", "restore"} {
		t.Run(failure, func(t *testing.T) { checkSocketTransition(t, failure) })
	}
}
func checkSocketTransition(t *testing.T, failure string) {
	t.Helper()
	f := &socketTransition{t: t, failure: failure, context: "owner", sentinel: errors.New("controlled failure")}
	listener, err := listenWithSocketLabel("broker", "unix", "unused", socketLabelOps{f.current, f.set, f.listen})
	if f.created != nil {
		defer f.created.Close()
	}
	if (err != nil) != (failure != "") {
		t.Fatalf("failure=%s err=%v", failure, err)
	}
	if failure != "" && !errors.Is(err, f.sentinel) {
		t.Fatalf("original failure lost: %v", err)
	}
	expected := []string{"broker", "owner"}
	if failure == "read" {
		expected = nil
	}
	if !slices.Equal(f.writes, expected) {
		t.Fatalf("wrong context sequence: %v", f.writes)
	}
	assertSocketTransitionResult(t, f, listener)
}
func assertSocketTransitionResult(t *testing.T, f *socketTransition, listener net.Listener) {
	t.Helper()
	if (f.failure == "read" || f.failure == "set") && f.calls != 0 {
		t.Fatal("listener created after context refusal")
	}
	if f.failure == "restore" {
		if listener != nil || f.created == nil || !f.created.closed.Load() {
			t.Fatal("restore failure returned an open listener")
		}
		return
	}
	if f.context != "owner" {
		t.Fatal("prior socket context not restored")
	}
}

type selinuxStartCase struct {
	name, label                string
	enabled, readFail, refused bool
}

func TestSELinuxStartInspectsBeforeStartingInnerDocker(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("SELinux context parser is Linux-specific")
	}
	for _, tc := range []selinuxStartCase{
		{"first slot", "system_u:system_r:container_t:s0:c12,c34", true, false, false},
		{"different slot", "system_u:system_r:container_t:s0:c56,c78", true, false, false},
		{"inspection refused", "", true, true, true},
		{"missing private categories", "system_u:system_r:container_t:s0", true, false, true},
		{"unsafe level", "system_u:system_r:container_t:s0:c1,c2 --privileged", true, false, true},
		{"non-SELinux control", "invalid and ignored", false, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) { checkSELinuxStart(t, tc) })
	}
}
func checkSELinuxStart(t *testing.T, tc selinuxStartCase) {
	t.Helper()
	calls := fakeContainerTools(t, os.Getpid(), os.Getpid(), false)
	t.Setenv("SAM_TEST_SLOT_LABEL", tc.label)
	if tc.readFail {
		t.Setenv("SAM_TEST_LABEL_READ_FAIL", "1")
	}
	layout, _ := executableFixture(t)
	c := containerLauncher{layout: layout, selinux: tc.enabled}
	if tc.enabled {
		t.Setenv("SAM_TEST_DOCKER_INFO", `["name=selinux","name=seccomp,profile=builtin"]`)
	}
	address, err := c.Start(context.Background(), testSpec(layout))
	if (err != nil) != tc.refused {
		t.Fatalf("start returned %q, %v", address, err)
	}
	log := calls()
	inspect := strings.Index(log, "{{.ProcessLabel}}")
	inner := strings.Index(log, "--name sam-ws-01ws-docker")
	if tc.enabled && inspect < 0 {
		t.Fatal("Start skipped context inspection")
	}
	if tc.refused {
		if inner >= 0 {
			t.Fatal("inner Docker started after context refusal")
		}
		return
	}
	if address != "127.0.0.1:40000" || inner < 0 {
		t.Fatal("control never started the inner container")
	}
	assertInnerSELinuxContext(t, tc, log, inspect, inner)
}
func assertInnerSELinuxContext(t *testing.T, tc selinuxStartCase, log string, inspect, inner int) {
	t.Helper()
	if !tc.enabled {
		if inspect >= 0 || strings.Contains(log, "label=level:") || strings.Contains(log, "label=type:") {
			t.Fatal("non-SELinux Start changed labels")
		}
		return
	}
	if inspect > inner {
		t.Fatal("inner container started before context inspection")
	}
	level, err := validatedSlotLevel(tc.label)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(log[inner:], "--security-opt label=level:"+level) {
		t.Fatal("Start did not forward its slot's private categories")
	}
	if !strings.Contains(log[inner:], "--security-opt label=type:container_userns_t") {
		t.Fatal("Start did not select the confined rootless Docker type")
	}
	if !strings.Contains(log[:inner], "--security-opt label=type:container_userns_t") {
		t.Fatal("Start did not select the paired workspace's confined type")
	}
}

func TestSELinuxPairKeepsWorkspaceRestrictions(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		c := containerLauncher{layout: Layout{Root: "/opt/sam"}, selinux: enabled, innerProfile: "unconfined"}
		args := c.slotArgs(testSpec(c.layout))
		want := []string{"no-new-privileges"}
		if enabled {
			want = append(want, "label=type:container_userns_t")
		}
		if !slices.Equal(values(args, "--security-opt"), want) {
			t.Fatal("workspace changed its syscall, system-path or AppArmor restrictions")
		}
		if !slices.Equal(values(args, "--user"), []string{"1000:1000"}) || !slices.Equal(values(args, "--cap-drop"), []string{"ALL"}) {
			t.Fatal("workspace lost its unprivileged user or capability drop")
		}
		for _, forbidden := range []string{"--device", "--cap-add", "--privileged"} {
			if slices.Contains(args, forbidden) {
				t.Fatalf("workspace received %s", forbidden)
			}
		}
	}
}

func TestSELinuxStartRechecksDaemonConfinementBeforeChanges(t *testing.T) {
	for _, tc := range []struct {
		name, answer string
		captured     bool
	}{
		{"custom after admission", `["name=selinux","name=seccomp,profile=custom"]`, true},
		{"unconfined after admission", `["name=selinux","name=seccomp,profile=unconfined"]`, true},
		{"missing seccomp after admission", `["name=selinux"]`, true},
		{"duplicate seccomp after admission", `["name=selinux","name=seccomp,profile=builtin","name=seccomp,profile=builtin"]`, true},
		{"conflicting seccomp after admission", `["name=selinux","name=seccomp,profile=builtin","name=seccomp,profile=custom"]`, true},
		{"SELinux disabled after admission", `["name=seccomp,profile=builtin"]`, true},
		{"SELinux enabled after admission", `["name=selinux","name=seccomp,profile=builtin"]`, false},
		{"unreadable after admission", `null`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := fakeContainerTools(t, os.Getpid(), os.Getpid(), false)
			t.Setenv("SAM_TEST_DOCKER_INFO", tc.answer)
			c := containerLauncher{layout: Layout{Root: t.TempDir()}, selinux: tc.captured}
			if _, err := c.Start(t.Context(), testSpec(c.layout)); err == nil {
				t.Fatal("started after Docker's confinement changed")
			}
			if strings.TrimSpace(calls()) != "docker info --format {{json .SecurityOptions}}" {
				t.Fatal("changed containers or networks before admission refused")
			}
		})
	}
}

func TestSELinuxBrokerSelectsOnlyThePairedSocketContext(t *testing.T) {
	for _, failure := range []string{"", "missing", "refused"} {
		t.Run(failure, func(t *testing.T) {
			got, err := brokerSELinuxContext(func(options []string) (string, string, error) {
				if !slices.Equal(options, []string{"type:container_userns_t", "level:s0"}) {
					t.Fatal("broker changed its fixed type or shared level")
				}
				switch failure {
				case "missing":
					return "", "", nil
				case "refused":
					return "", "", errors.New("controlled policy refusal")
				default:
					return "paired-socket-context", "unused-file-context", nil
				}
			})
			if (err != nil) != (failure != "") || (failure == "" && got != "paired-socket-context") {
				t.Fatal("socket context derivation did not retain the policy result or refusal")
			}
		})
	}
}

func TestBrokerPermissionFailureClosesTheListener(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	if err := os.MkdirAll(filepath.Dir(layout.BrokerSocket()), 0o700); err != nil {
		t.Fatal(err)
	}
	var created *observedListener
	listener, err := listenForSlotsWith(t.Context(), layout, func(network, address string) (net.Listener, error) {
		l, err := net.Listen(network, address)
		if err != nil {
			return nil, err
		}
		created = &observedListener{Listener: l}
		// Reproduce a filesystem setup failure after creation without changing a host path.
		if err := os.Remove(address); err != nil {
			_ = l.Close()
			return nil, err
		}
		return created, nil
	})
	if err == nil || listener != nil || created == nil || !created.closed.Load() {
		t.Fatal("failed socket setup left a listener open")
	}
}
