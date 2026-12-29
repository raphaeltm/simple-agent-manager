//go:build integration

package machine

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestRealDockerPrivilegedSysfsLimitValidator(t *testing.T) {
	const refusal = `OCI runtime create failed: runc create failed: error mounting "sysfs" to rootfs at "/sys": mount src=sysfs, dst=/sys, dstFd=/proc/thread-self/fd/15, flags=MS_NOSUID|MS_NODEV|MS_NOEXEC: operation not permitted`
	state := func(fields map[string]any) string {
		bytes, err := json.Marshal(fields)
		if err != nil {
			t.Fatal(err)
		}
		return string(bytes)
	}
	valid := func() map[string]any {
		return map[string]any{"Running": false, "Pid": 0, "Status": "created", "Error": refusal}
	}
	cli := "docker: Error response from daemon: " + refusal + "\nRun 'docker run --help' for more information"
	if got := privilegedSysfsLimitFailure(125, cli, state(valid())); got != "" {
		t.Fatalf("valid observed refusal rejected: %s", got)
	}
	for name, message := range map[string]string{
		"generic EPERM":      "operation not permitted",
		"wrong filesystem":   strings.ReplaceAll(refusal, `error mounting "sysfs"`, `error mounting "proc"`),
		"wrong target":       strings.ReplaceAll(refusal, `at "/sys":`, `at "/elsewhere":`),
		"wrong source":       strings.ReplaceAll(refusal, "mount src=sysfs", "mount src=proc"),
		"missing OCI create": strings.ReplaceAll(refusal, "OCI runtime create failed:", ""),
		"alternate flags":    strings.ReplaceAll(refusal, "MS_NOSUID|MS_NODEV|MS_NOEXEC", "MS_RDONLY"),
	} {
		t.Run(name, func(t *testing.T) {
			fields := valid()
			fields["Error"] = message
			if privilegedSysfsLimitFailure(125, message, state(fields)) == "" {
				t.Fatal("unrelated failure accepted as the known limit")
			}
		})
	}
	for _, code := range []int{0, 1, 126} {
		if privilegedSysfsLimitFailure(code, cli, state(valid())) == "" {
			t.Fatalf("unexpected exit %d accepted", code)
		}
	}
	for name, mutate := range map[string]func(map[string]any){
		"noncreated":       func(s map[string]any) { s["Status"] = "exited" },
		"running":          func(s map[string]any) { s["Running"] = true },
		"nonzero pid":      func(s map[string]any) { s["Pid"] = 42 },
		"missing Running":  func(s map[string]any) { delete(s, "Running") },
		"null Running":     func(s map[string]any) { s["Running"] = nil },
		"missing Pid":      func(s map[string]any) { delete(s, "Pid") },
		"null Pid":         func(s map[string]any) { s["Pid"] = nil },
		"wrong field type": func(s map[string]any) { s["Running"] = "false" },
		"mismatched error": func(s map[string]any) { s["Error"] = "operation not permitted" },
		"different dstFd":  func(s map[string]any) { s["Error"] = strings.ReplaceAll(refusal, "/fd/15", "/fd/16") },
		"trailing error":   func(s map[string]any) { s["Error"] = refusal + ": another failure" },
	} {
		t.Run(name, func(t *testing.T) {
			fields := valid()
			mutate(fields)
			if privilegedSysfsLimitFailure(125, cli, state(fields)) == "" {
				t.Fatal("invalid or uncorrelated inspected state accepted")
			}
		})
	}
	for _, malformed := range []string{"{", "null", "[]"} {
		if privilegedSysfsLimitFailure(125, cli, malformed) == "" {
			t.Fatal("malformed or absent state accepted")
		}
	}
}
