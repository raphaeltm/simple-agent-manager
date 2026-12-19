package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Linux sched.h PF_KTHREAD. PF_USER_WORKER is deliberately not included:
// kernel workers created by userspace can still write workspace data.
const preservationKernelThreadFlag uint64 = 0x00200000

func verifyStandalonePreservationProcesses(ctx context.Context) error {
	return verifyPreservationProcessInventory(ctx, "/proc", os.Getpid())
}

func verifyPreservationProcessInventory(ctx context.Context, root string, self int) error {
	return verifyPreservationProcessInventoryAsUser(ctx, root, self, os.Getuid(), os.Geteuid())
}

// Cloudflare exposes the microVM's /proc, including its privileged init and
// kernel threads, rather than making the baked entrypoint PID 1. Scan the whole
// inventory so adopted workload children remain visible in either topology.
func verifyPreservationProcessInventoryAsUser(ctx context.Context, root string, self, uid, euid int) error {
	dir, err := os.Open(root)
	if err != nil {
		return err
	}
	defer dir.Close()
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		entries, readErr := dir.ReadDir(1)
		for _, entry := range entries {
			if err := verifyPreservationProcessEntry(root, entry.Name(), self, uid != 0 && euid != 0); err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

type preservationProcessStat struct {
	name   string
	state  byte
	parent int
	flags  uint64
}

func verifyPreservationProcessEntry(root, name string, self int, unprivilegedAgent bool) error {
	pid, err := strconv.Atoi(name)
	if err != nil || pid == self {
		return nil
	}
	data, err := os.ReadFile(filepath.Join(root, name, "stat"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	process, err := parsePreservationProcessStat(data, pid)
	if err != nil {
		return err
	}
	if process.state == 'Z' || process.state == 'X' || process.flags&preservationKernelThreadFlag != 0 {
		return nil
	}
	if unprivilegedAgent && pid == 1 && process.name == "init" && process.parent == 0 {
		privileged, err := preservationProcessHasRootUIDs(filepath.Join(root, name, "status"))
		if err != nil {
			return err
		}
		if privileged {
			return nil
		}
	}
	return fmt.Errorf("workspace process %d remains outside the drained runtime", pid)
}

func parsePreservationProcessStat(data []byte, pid int) (preservationProcessStat, error) {
	invalid := errors.New("cannot establish workspace process state")
	text := string(data)
	start, end := strings.IndexByte(text, '('), strings.LastIndexByte(text, ')')
	if start < 1 || end < start || end+1 >= len(text) || text[end+1] != ' ' {
		return preservationProcessStat{}, invalid
	}
	recordedPID, err := strconv.Atoi(strings.TrimSpace(text[:start]))
	if err != nil || recordedPID != pid || pid <= 0 {
		return preservationProcessStat{}, invalid
	}
	fields := strings.Fields(text[end+1:])
	if len(fields) < 7 || len(fields[0]) != 1 || !strings.ContainsRune("RSDZTtXxKWPI", rune(fields[0][0])) {
		return preservationProcessStat{}, invalid
	}
	parent, err := strconv.Atoi(fields[1])
	if err != nil || parent < 0 {
		return preservationProcessStat{}, invalid
	}
	flags, err := strconv.ParseUint(fields[6], 10, 64)
	if err != nil {
		return preservationProcessStat{}, invalid
	}
	return preservationProcessStat{name: text[start+1 : end], state: fields[0][0], parent: parent, flags: flags}, nil
}

func preservationProcessHasRootUIDs(path string) (bool, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return false, err
	}
	var uids []string
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || fields[0] != "Uid:" {
			continue
		}
		if uids != nil || len(fields) != 5 {
			return false, errors.New("cannot establish platform init identity")
		}
		uids = fields[1:]
	}
	if uids == nil {
		return false, errors.New("cannot establish platform init identity")
	}
	return preservationUIDsAreRoot(uids)
}

func preservationUIDsAreRoot(uids []string) (bool, error) {
	root := true
	for _, value := range uids {
		uid, err := strconv.ParseUint(value, 10, 32)
		if err != nil {
			return false, errors.New("cannot establish platform init identity")
		}
		root = root && uid == 0
	}
	return root, nil
}
