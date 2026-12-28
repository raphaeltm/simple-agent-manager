package main

import (
	"errors"
	"io"
	"os"
	"strconv"
	"syscall"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

// A launcher that hands the credential over on a descriptor tells SAM the agent protects it. An
// agent that could not protect itself must therefore leave the descriptor unread and not start.
func TestAnAgentThatCannotHardenItselfLeavesItsCredentialUnread(t *testing.T) {
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer read.Close()
	const secret = "slot-secret-for-the-hand-over-test"
	if _, err := write.WriteString(secret); err != nil {
		t.Fatal(err)
	}
	write.Close()
	// The agent closes the descriptor it reads, so it gets a copy of this end.
	fd, err := syscall.Dup(int(read.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(config.EnvCallbackTokenFD, strconv.Itoa(fd))

	calls := 0
	saved := hardenProcess
	t.Cleanup(func() { hardenProcess = saved })
	hardenProcess = func() error {
		calls++
		return errors.New("the kernel refused")
	}

	if _, err := loadAgentConfig(); err == nil {
		t.Fatal("the agent started without protecting its credential")
	}
	if calls == 0 {
		t.Fatal("hardening was never attempted")
	}
	// The descriptor is still open and the credential still in the pipe.
	if err := syscall.Close(fd); err != nil {
		t.Errorf("the descriptor was closed: %v", err)
	}
	left, err := io.ReadAll(read)
	if err != nil {
		t.Fatal(err)
	}
	if string(left) != secret {
		t.Errorf("the credential was read: %d of %d bytes left", len(left), len(secret))
	}
}

// Without the hand-over the same failure does not stop start-up here: there is nothing to read
// yet, and protectControlPlaneCredentials decides for that case.
func TestHardeningBeforeTheHandOverOnlyAppliesToTheHandOver(t *testing.T) {
	saved := hardenProcess
	t.Cleanup(func() { hardenProcess = saved })
	hardenProcess = func() error { return errors.New("the kernel refused") }
	t.Setenv(config.EnvCallbackTokenFD, "")
	if err := hardenBeforeCredentialHandOver(); err != nil {
		t.Errorf("an agent without a hand-over was stopped: %v", err)
	}
	t.Setenv(config.EnvCallbackTokenFD, "3")
	if err := hardenBeforeCredentialHandOver(); err == nil {
		t.Error("an agent with a hand-over went on after a failed hardening")
	}
}
