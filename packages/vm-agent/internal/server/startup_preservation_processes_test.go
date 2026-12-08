package server

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func writePreservationProc(t *testing.T, root string, pid int, comm, state string, ppid int, flags uint64, uids string) {
	t.Helper()
	dir := filepath.Join(root, fmt.Sprint(pid))
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	// Linux proc stat fields 1-9; comm may contain spaces or parentheses.
	stat := fmt.Sprintf("%d (%s) %s %d 0 0 0 0 %d\n", pid, comm, state, ppid, flags)
	if err := os.WriteFile(filepath.Join(dir, "stat"), []byte(stat), 0600); err != nil {
		t.Fatal(err)
	}
	if uids != "" {
		if err := os.WriteFile(filepath.Join(dir, "status"), []byte("Uid:\t"+uids+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func nativeCloudflareProcFixture(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	writePreservationProc(t, root, 1, "init", "S", 0, 0, "0 0 0 0")
	writePreservationProc(t, root, 2, "kthreadd", "S", 0, 0x00200000, "")
	writePreservationProc(t, root, 17, "arbitrary kernel name", "I", 2, 0x00200000, "")
	writePreservationProc(t, root, 70, "crun", "Z", 1, 0, "")
	writePreservationProc(t, root, 71, "vm-agent", "S", 1, 0, "1000 1000 1000 1000")
	return root
}

func TestPreservationInventoryRuntimeTopology(t *testing.T) {
	cases := []struct {
		name            string
		self, uid, euid int
		pid, ppid       int
		comm, state     string
		flags           uint64
		uids            string
		wantErr         bool
	}{
		{name: "isolated agent PID1", self: 1, uid: 1000, euid: 1000},
		{name: "native privileged init", self: 71, uid: 1000, euid: 1000, pid: 1, comm: "init", state: "S", uids: "0 0 0 0"},
		{name: "kernel thread without trusted name", self: 71, uid: 1000, euid: 1000, pid: 19, ppid: 2, comm: "arbitrary ) kernel name", state: "I", flags: 0x00200000},
		{name: "fake user init", self: 71, uid: 1000, euid: 1000, pid: 1, comm: "init", state: "S", uids: "1000 1000 1000 1000", wantErr: true},
		{name: "root agent cannot trust init", self: 71, pid: 1, comm: "init", state: "S", uids: "0 0 0 0", wantErr: true},
		{name: "effective root cannot trust init", self: 71, uid: 1000, pid: 1, comm: "init", state: "S", uids: "0 0 0 0", wantErr: true},
		{name: "real root cannot trust init", self: 71, euid: 1000, pid: 1, comm: "init", state: "S", uids: "0 0 0 0", wantErr: true},
		{name: "root nonPID1 init", self: 71, uid: 1000, euid: 1000, pid: 9, comm: "init", state: "S", uids: "0 0 0 0", wantErr: true},
		{name: "PID1 wrong parent", self: 71, uid: 1000, euid: 1000, pid: 1, ppid: 9, comm: "init", state: "S", uids: "0 0 0 0", wantErr: true},
		{name: "PID1 wrong name", self: 71, uid: 1000, euid: 1000, pid: 1, comm: "shell", state: "S", uids: "0 0 0 0", wantErr: true},
		{name: "PID1 missing UID", self: 71, uid: 1000, euid: 1000, pid: 1, comm: "init", state: "S", wantErr: true},
		{name: "PID1 saved user UID", self: 71, uid: 1000, euid: 1000, pid: 1, comm: "init", state: "S", uids: "0 0 1000 0", wantErr: true},
		{name: "PID1 malformed UID", self: 71, uid: 1000, euid: 1000, pid: 1, comm: "init", state: "S", uids: "0 x 0 0", wantErr: true},
		{name: "spoofed kernel name", self: 71, uid: 1000, euid: 1000, pid: 19, ppid: 2, comm: "kthreadd", state: "S", uids: "0 0 0 0", wantErr: true},
		{name: "user IO worker", self: 71, uid: 1000, euid: 1000, pid: 19, ppid: 2, comm: "iou-wrk", state: "S", flags: 0x00004000, wantErr: true},
		{name: "adopted user writer", self: 71, uid: 1000, euid: 1000, pid: 91, ppid: 1, comm: "sh", state: "S", uids: "1000 1000 1000 1000", wantErr: true},
		{name: "unknown root writer", self: 71, uid: 1000, euid: 1000, pid: 91, ppid: 1, comm: "root writer", state: "S", uids: "0 0 0 0", wantErr: true},
		{name: "zombie", self: 71, uid: 1000, euid: 1000, pid: 91, comm: "old child", state: "Z"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			writePreservationProc(t, root, tc.self, "vm-agent", "S", 1, 0, "")
			if tc.pid != 0 {
				writePreservationProc(t, root, tc.pid, tc.comm, tc.state, tc.ppid, tc.flags, tc.uids)
			}
			err := verifyPreservationProcessInventoryAsUser(context.Background(), root, tc.self, tc.uid, tc.euid)
			if (err != nil) != tc.wantErr {
				t.Fatalf("inventory error=%v wantErr=%v", err, tc.wantErr)
			}
		})
	}
}

func TestPreservationInventoryNativeCloudflareRejectsUnknownWriters(t *testing.T) {
	root := nativeCloudflareProcFixture(t)
	if err := verifyPreservationProcessInventoryAsUser(context.Background(), root, 71, 1000, 1000); err != nil {
		t.Fatalf("native runtime cannot capture: %v", err)
	}
	writePreservationProc(t, root, 99, "detached writer", "S", 1, 0, "1000 1000 1000 1000")
	if err := verifyPreservationProcessInventoryAsUser(context.Background(), root, 71, 1000, 1000); err == nil {
		t.Fatal("unknown orphan writer allowed")
	}
}

func TestPreservationInventoryRefusesMalformedIdentity(t *testing.T) {
	cases := []struct{ name, stat, status string }{
		{name: "PID mismatch", stat: "9 (init) S 0 0 0 0 0 0", status: "Uid: 0 0 0 0\n"},
		{name: "flags overflow", stat: "1 (init) S 0 0 0 0 0 18446744073709551616"},
		{name: "negative flags", stat: "1 (init) S 0 0 0 0 0 -1"},
		{name: "malformed flags", stat: "1 (init) S 0 0 0 0 0 nope"},
		{name: "truncated stat", stat: "1 (init) S 0"},
		{name: "invalid state", stat: "1 (init) ZZ 0 0 0 0 0 2097152"},
		{name: "missing stat delimiter", stat: "1 (init)S 0 0 0 0 0 2097152"},
		{name: "negative parent", stat: "1 (init) S -1 0 0 0 0 2097152"},
		{name: "duplicate UID", stat: "1 (init) S 0 0 0 0 0 0", status: "Uid: 0 0 0 0\nUid: 0 0 0 0\n"},
		{name: "truncated UID", stat: "1 (init) S 0 0 0 0 0 0", status: "Uid: 0 0 0\n"},
		{name: "UID overflow", stat: "1 (init) S 0 0 0 0 0 0", status: "Uid: 0 0 0 4294967296\n"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			dir := filepath.Join(root, "1")
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "stat"), []byte(tc.stat), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "status"), []byte(tc.status), 0600); err != nil {
				t.Fatal(err)
			}
			if err := verifyPreservationProcessInventoryAsUser(context.Background(), root, 71, 1000, 1000); err == nil {
				t.Fatal("malformed process identity accepted")
			}
		})
	}
}

func TestStandalonePreservationHonorsCancellationOutsidePID1(t *testing.T) {
	if os.Getpid() == 1 {
		t.Skip("test needs the non-PID1 production topology")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := verifyStandalonePreservationProcesses(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("production inventory wrapper bypassed cancellation: %v", err)
	}
}
