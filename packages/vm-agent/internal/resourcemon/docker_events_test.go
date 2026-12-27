package resourcemon

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseDockerOOMEvent(t *testing.T) {
	tests := []struct {
		name    string
		input   string
		want    parsedDockerOOMEvent
		wantErr bool
	}{
		{
			name:  "oom event",
			input: `{"status":"oom","id":"abc123","Type":"container","Action":"oom","Actor":{"ID":"abc123","Attributes":{"name":"workspace-app","sam.workspace.id":"ws-1"}},"time":1780000000}`,
			want: parsedDockerOOMEvent{
				ok:            true,
				action:        "oom",
				workspaceID:   "ws-1",
				containerID:   "abc123",
				containerName: "workspace-app",
			},
		},
		{
			name:  "die 137 event",
			input: `{"status":"die","id":"def456","Type":"container","Action":"die","Actor":{"ID":"def456","Attributes":{"name":"worker","sam.workspace.id":"ws-2","exitCode":"137"}},"timeNano":1780000000123456789}`,
			want: parsedDockerOOMEvent{
				ok:            true,
				action:        "die",
				exitCode:      "137",
				workspaceID:   "ws-2",
				containerID:   "def456",
				containerName: "worker",
			},
		},
		{
			name:  "die non oom ignored",
			input: `{"status":"die","id":"ghi789","Type":"container","Action":"die","Actor":{"ID":"ghi789","Attributes":{"name":"worker","sam.workspace.id":"ws-3","exitCode":"0"}}}`,
		},
		{
			name:  "non container event ignored",
			input: `{"status":"oom","id":"abc123","Type":"volume","Action":"oom","Actor":{"ID":"abc123","Attributes":{"name":"worker"}}}`,
		},
		{
			name:    "invalid json",
			input:   `not json`,
			wantErr: true,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			event, ok, err := ParseDockerOOMEvent(test.input)
			assertParsedDockerOOMEvent(t, event, ok, err, test.want, test.wantErr)
		})
	}
}

type parsedDockerOOMEvent struct {
	ok            bool
	action        string
	exitCode      string
	workspaceID   string
	containerID   string
	containerName string
}

func assertParsedDockerOOMEvent(t *testing.T, event ContainerOOMEvent, ok bool, err error, want parsedDockerOOMEvent, wantErr bool) {
	t.Helper()
	if (err != nil) != wantErr {
		t.Fatalf("ParseDockerOOMEvent() error = %v, wantErr %v", err, wantErr)
	}
	if wantErr {
		return
	}
	if err != nil {
		t.Fatalf("ParseDockerOOMEvent() error = %v", err)
	}

	got := parsedDockerOOMEvent{
		ok:            ok,
		action:        event.Action,
		exitCode:      event.ExitCode,
		workspaceID:   event.WorkspaceID,
		containerID:   event.ContainerID,
		containerName: event.ContainerName,
	}
	if got != want {
		t.Fatalf("ParseDockerOOMEvent() = %#v, want %#v", got, want)
	}
	if ok && event.OccurredAt.IsZero() {
		t.Fatal("OccurredAt should be set")
	}
}

func TestDockerEventTimeUsesNanoWhenPresent(t *testing.T) {
	got := dockerEventTime(1, 2_000_000_000)
	want := time.Unix(2, 0).UTC()
	if !got.Equal(want) {
		t.Fatalf("dockerEventTime() = %s, want %s", got, want)
	}
}

func TestDefaultDockerEventCommandArgs(t *testing.T) {
	cmd := defaultDockerEventCommand(context.Background())
	want := []string{
		"docker",
		"events",
		"--filter", "event=oom",
		"--filter", "event=die",
		"--format", "{{json .}}",
	}
	if len(cmd.Args) != len(want) {
		t.Fatalf("Args=%#v, want %#v", cmd.Args, want)
	}
	for i := range want {
		if (i == 0 && filepath.Base(cmd.Args[i]) != want[i]) || (i != 0 && cmd.Args[i] != want[i]) {
			t.Fatalf("Args[%d]=%q, want %q; full args=%#v", i, cmd.Args[i], want[i], cmd.Args)
		}
	}
}

func TestDockerEventSubscriberCloseStopsCommand(t *testing.T) {
	var callbackWorkspaceID string
	var callbackContainerID string
	subscriber := NewDockerEventSubscriber(DockerEventSubscriberConfig{
		EventBuffer: 1,
		CommandFactory: func(ctx context.Context) *exec.Cmd {
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestDockerEventSubscriberHelperProcess", "--")
			cmd.Env = append(os.Environ(), "SAM_TEST_DOCKER_EVENT_HELPER=1")
			return cmd
		},
		OnContainerOOM: func(workspaceID, containerID string) {
			callbackWorkspaceID = workspaceID
			callbackContainerID = containerID
		},
	})

	if err := subscriber.Start(context.Background()); err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	select {
	case event := <-subscriber.Events():
		if event.WorkspaceID != "ws-helper" || event.ContainerID != "container-helper" {
			t.Fatalf("unexpected event: %#v", event)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for helper OOM event")
	}

	done := make(chan struct{})
	go func() {
		_ = subscriber.Close()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Close() timed out; Docker event command was not cleaned up")
	}
	if callbackWorkspaceID != "ws-helper" || callbackContainerID != "container-helper" {
		t.Fatalf("callback got workspace=%q container=%q", callbackWorkspaceID, callbackContainerID)
	}
}

func TestDockerEventSubscriberHelperProcess(t *testing.T) {
	if os.Getenv("SAM_TEST_DOCKER_EVENT_HELPER") != "1" {
		return
	}
	if os.Getenv("SAM_TEST_DOCKER_EVENT_OVERSIZED") == "1" {
		_, _ = fmt.Fprintln(os.Stdout, strings.Repeat("x", 128*1024))
		select {}
	}
	_, _ = fmt.Fprintln(os.Stdout, `{"status":"oom","id":"container-helper","Type":"container","Action":"oom","Actor":{"ID":"container-helper","Attributes":{"name":"helper","sam.workspace.id":"ws-helper"}}}`)
	_ = os.Stdout.Sync()
	if os.Getenv("SAM_TEST_DOCKER_EVENT_EXIT") == "1" {
		os.Exit(0)
	}
	select {}
}

func TestDockerEventSubscriberReconnectsAfterStartFailureAndDisconnect(t *testing.T) {
	var attempts atomic.Int32
	subscriber := NewDockerEventSubscriber(DockerEventSubscriberConfig{
		ReconnectInterval: 10 * time.Millisecond,
		CommandFactory: func(ctx context.Context) *exec.Cmd {
			if attempts.Add(1) == 1 {
				return exec.CommandContext(ctx, "/nonexistent-sam-test-docker")
			}
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestDockerEventSubscriberHelperProcess", "--")
			cmd.Env = append(os.Environ(), "SAM_TEST_DOCKER_EVENT_HELPER=1", "SAM_TEST_DOCKER_EVENT_EXIT=1")
			return cmd
		},
	})
	if err := subscriber.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer subscriber.Close()
	for i := 0; i < 2; i++ {
		select {
		case event, ok := <-subscriber.Events():
			if !ok || event.ContainerID != "container-helper" {
				t.Fatalf("stream ended or lost event: %#v", event)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("stream did not reconnect")
		}
	}
	if attempts.Load() < 3 {
		t.Fatalf("attempts=%d", attempts.Load())
	}
}

func TestDockerEventSubscriberOversizedLineDoesNotHangReconnect(t *testing.T) {
	var attempts atomic.Int32
	subscriber := NewDockerEventSubscriber(DockerEventSubscriberConfig{
		ReconnectInterval: 10 * time.Millisecond,
		CommandFactory: func(ctx context.Context) *exec.Cmd {
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestDockerEventSubscriberHelperProcess", "--")
			cmd.Env = append(os.Environ(), "SAM_TEST_DOCKER_EVENT_HELPER=1")
			if attempts.Add(1) == 1 {
				cmd.Env = append(cmd.Env, "SAM_TEST_DOCKER_EVENT_OVERSIZED=1")
			}
			return cmd
		},
	})
	if err := subscriber.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer subscriber.Close()
	select {
	case event := <-subscriber.Events():
		if event.ContainerID != "container-helper" {
			t.Fatalf("unexpected event %#v", event)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("oversized stream blocked reconnect")
	}
}

func TestDockerEventSubscriberCloseCancelsReconnectDelay(t *testing.T) {
	attempted := make(chan struct{}, 1)
	subscriber := NewDockerEventSubscriber(DockerEventSubscriberConfig{
		ReconnectInterval: time.Hour,
		CommandFactory: func(ctx context.Context) *exec.Cmd {
			attempted <- struct{}{}
			return exec.CommandContext(ctx, "/nonexistent-sam-test-docker")
		},
	})
	if err := subscriber.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	<-attempted
	done := make(chan struct{})
	go func() { _ = subscriber.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("close waited for reconnect timer")
	}
}

// The event stream runs the host's docker CLI; it must not hand the agent's control-plane
// credential to it. Entered through Start with the production command factory.
func TestDockerEventStreamDoesNotPassControlPlaneCredentials(t *testing.T) {
	dir := t.TempDir()
	dump := filepath.Join(dir, "env")
	cli := filepath.Join(dir, "docker")
	script := "#!/bin/sh\nenv > '" + dump + ".tmp' && mv '" + dump + ".tmp' '" + dump + "'\nexec sleep 30\n"
	if err := os.WriteFile(cli, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SAM_DOCKER_CLI_PATH", cli)
	t.Setenv("CALLBACK_TOKEN", "fake-node-credential-for-child-env-tests")
	t.Setenv("SAM_CHILD_ENV_LIVENESS", "present")

	sub := NewDockerEventSubscriber(DockerEventSubscriberConfig{ReconnectInterval: time.Second})
	if err := sub.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer sub.Close()
	var data []byte
	deadline := time.Now().Add(10 * time.Second)
	for {
		var err error
		if data, err = os.ReadFile(dump); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the docker events command never ran")
		}
		time.Sleep(20 * time.Millisecond)
	}
	env := string(data)
	if !strings.Contains(env, "SAM_CHILD_ENV_LIVENESS=present") {
		t.Fatal("docker events did not get the agent's ordinary environment")
	}
	if strings.Contains(env, "CALLBACK_TOKEN=") {
		t.Fatal("docker events inherited the agent's control-plane credential")
	}
}
