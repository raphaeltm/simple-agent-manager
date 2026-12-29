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
		t.Run(name, func(t *testing.T) {
			for _, mount := range values(args, "--volume") {
				parts := strings.Split(mount, ":")
				if len(parts) != 3 || !slices.Contains(strings.Split(parts[2], ","), "z") {
					t.Errorf("shared label missing: %s", mount)
				}
				source := parts[0]
				allowed := []string{layout.Binary(), layout.Node(), layout.Agents(), layout.Run(), layout.Docker(), layout.SlotDir("01WS"), filepath.Join(layout.Docker(), "cli-plugins"), "/opt/sam-codex-c2"}
				if !slices.Contains(allowed, source) {
					t.Errorf("relabels an unlisted source: %s", source)
				}
				writable := source == layout.SlotDir("01WS") || (name == "warm" && (source == layout.Agents() || source == "/opt/sam-codex-c2"))
				if slices.Contains(strings.Split(parts[2], ","), "ro") == writable {
					t.Errorf("changed mount write permission: %s", mount)
				}
			}
			if !slices.Equal(values(args, "--cap-drop"), []string{"ALL"}) {
				t.Error("capability drop lost")
			}
			for _, option := range values(args, "--security-opt") {
				if strings.Contains(option, "label=disable") || strings.Contains(option, "label=type:") {
					t.Errorf("confinement weakened: %s", option)
				}
			}
		})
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
		if strings.HasPrefix(arg, "label=") {
			t.Error("slot's random categories overwritten")
		}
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

func TestSELinuxSocketContextTransitions(t *testing.T) {
	for _, failure := range []string{"", "read", "set", "listen", "restore"} {
		t.Run(failure, func(t *testing.T) {
			current := "owner"
			var writes []string
			calls := 0
			var created *observedListener
			sentinel := errors.New("controlled failure")
			ops := socketLabelOps{
				current: func() (string, error) {
					if failure == "read" {
						return "", sentinel
					}
					return current, nil
				},
				set: func(next string) error {
					writes = append(writes, next)
					if (failure == "set" && next == "broker") || (failure == "restore" && next == "owner") {
						return sentinel
					}
					current = next
					return nil
				},
				listen: func(network, address string) (net.Listener, error) {
					calls++
					if current != "broker" {
						t.Error("listener created without broker context")
					}
					if failure == "listen" {
						return nil, sentinel
					}
					l, err := net.Listen("tcp", "127.0.0.1:0")
					if err != nil {
						return nil, err
					}
					created = &observedListener{Listener: l}
					return created, nil
				},
			}
			listener, err := listenWithSocketLabel("broker", "unix", "unused", ops)
			if (err != nil) != (failure != "") {
				t.Fatalf("failure=%s err=%v", failure, err)
			}
			if failure != "" && !errors.Is(err, sentinel) {
				t.Fatalf("original failure lost: %v", err)
			}
			if failure == "read" {
				if len(writes) != 0 || calls != 0 {
					t.Fatal("read failure changed context")
				}
				return
			}
			if !slices.Equal(writes, []string{"broker", "owner"}) {
				t.Fatalf("wrong context sequence: %v", writes)
			}
			if failure == "set" && calls != 0 {
				t.Fatal("listener created after context refusal")
			}
			if failure == "restore" {
				if listener != nil || created == nil || !created.closed.Load() {
					t.Fatal("restore failure returned an open listener")
				}
				return
			}
			if current != "owner" {
				t.Fatal("prior socket context not restored")
			}
			if listener != nil {
				_ = listener.Close()
			}
		})
	}
}

func TestSELinuxStartInspectsBeforeStartingInnerDocker(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("SELinux context parser is Linux-specific")
	}
	for _, tc := range []struct {
		name, label                string
		enabled, readFail, refused bool
	}{
		{"first slot", "system_u:system_r:container_t:s0:c12,c34", true, false, false},
		{"different slot", "system_u:system_r:container_t:s0:c56,c78", true, false, false},
		{"inspection refused", "", true, true, true},
		{"missing private categories", "system_u:system_r:container_t:s0", true, false, true},
		{"unsafe level", "system_u:system_r:container_t:s0:c1,c2 --privileged", true, false, true},
		{"non-SELinux control", "invalid and ignored", false, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := fakeContainerTools(t, os.Getpid(), os.Getpid(), false)
			t.Setenv("SAM_TEST_SLOT_LABEL", tc.label)
			if tc.readFail {
				t.Setenv("SAM_TEST_LABEL_READ_FAIL", "1")
			}
			layout := Layout{Root: t.TempDir()}
			c := containerLauncher{layout: layout, selinux: tc.enabled}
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
			if tc.enabled {
				if inspect > inner {
					t.Fatal("inner container started before context inspection")
				}
				level, levelErr := validatedSlotLevel(tc.label)
				if levelErr != nil {
					t.Fatal(levelErr)
				}
				if !strings.Contains(log[inner:], "--security-opt label=level:"+level) {
					t.Fatal("Start did not forward its slot's private categories")
				}
			} else if inspect >= 0 || strings.Contains(log, "label=level:") {
				t.Fatal("non-SELinux Start changed labels")
			}
		})
	}
}

func TestBrokerPermissionFailureClosesTheListener(t *testing.T) {
	path := filepath.Join(t.TempDir(), "broker.sock")
	var created *observedListener
	listener, err := listenForSlotsWith(path, func(network, address string) (net.Listener, error) {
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
