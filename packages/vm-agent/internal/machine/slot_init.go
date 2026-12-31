package machine

import (
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"os/signal"
	"syscall"

	"github.com/workspace/vm-agent/internal/childenv"
)

// SlotInitCommand is the argument that makes the agent binary run as a slot container's first
// process (slotArgs). It replaces Docker's --init.
const SlotInitCommand = "slot-init"

// RunSlotInit is process 1 of a slot container. Docker starts process 1 with the slot's whole
// environment, its credential included, and as the same user as everything in the workspace.
// Docker's own init (--init) could not keep the coding agent from reading that environment
// through /proc/1/environ. This one marks itself non-dumpable first, then does what --init did:
// it starts the agent, passes signals on, collects every exited process, and ends with the
// agent's exit status.
func RunSlotInit() int {
	self, err := os.Executable()
	if err != nil {
		slog.Error("Slot init cannot find its own binary", "error", err)
		return 1
	}
	return runSlotInit([]string{self})
}

func runSlotInit(argv []string) int {
	if err := childenv.HardenProcess(); err != nil {
		// Starting anyway keeps the workspace usable; children still get no credential from the
		// agent, but this process's environment stays readable to them.
		slog.Error("Slot init could not mark itself non-dumpable", "error", err)
		if os.Getuid() >= firstChatID { // a chat with ids of its own never has less protection than it was given
			return 1
		}
	}
	signals := make(chan os.Signal, 8)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP, syscall.SIGQUIT,
		syscall.SIGUSR1, syscall.SIGUSR2)
	defer signal.Stop(signals)

	cmd := exec.Command(argv[0], argv[1:]...)
	// Env stays nil on purpose: the agent needs the slot's credential, and inherits this process's
	// environment. The agent itself withholds it from everything it starts.
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		slog.Error("Slot init could not start the agent", "error", err)
		return 1
	}
	agent := cmd.Process.Pid
	childenv.ClearProcessEnv()

	exited := make(chan int, 1)
	go func() { exited <- reapUntilExit(agent) }()
	for {
		select {
		case code := <-exited:
			return code
		case sig := <-signals:
			if s, ok := sig.(syscall.Signal); ok {
				_ = syscall.Kill(agent, s)
			}
		}
	}
}

// reapUntilExit collects every process that ends in the container, orphans included, and returns
// the agent's exit status once the agent has ended. cmd.Wait is not used: it would race this loop
// for the agent's status.
func reapUntilExit(agent int) int {
	for {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, 0, nil)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		if err != nil {
			slog.Error("Slot init lost track of the agent", "error", err)
			return 1
		}
		if pid != agent {
			continue
		}
		if status.Signaled() {
			return 128 + int(status.Signal())
		}
		return status.ExitStatus()
	}
}
