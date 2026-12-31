package chatengine

import (
	"log/slog"
	"path/filepath"
)

// Main does the job that the agent binary was started for inside a chat's Docker service. ok is false
// if it was started for something else.
func Main(argv []string) (code int, ok bool) {
	if len(argv) == 0 {
		return 0, false
	}
	if filepath.Base(argv[0]) == PortProxy {
		return RunPortProxy(argv[1:]), true
	}
	if len(argv) < 2 {
		return 0, false
	}
	var err error
	switch argv[1] {
	case EnterCommand:
		err = Enter(argv[2:])
	case DaemonCommand:
		if len(argv) < 3 {
			argv = append(argv, "")
		}
		err = Daemon(argv[2], argv[3:])
	default:
		return 0, false
	}
	// Both become another program, so an answer means that they could not.
	slog.Error("The chat's Docker did not start", "error", err)
	return 1, true
}
