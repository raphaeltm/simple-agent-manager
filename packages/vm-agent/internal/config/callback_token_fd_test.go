package config

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

// handOver writes data into a pipe and returns the read end's descriptor number, owned by the
// caller. It is a raw descriptor, so the *os.File here cannot close it a second time.
func handOver(t *testing.T, data string) int {
	t.Helper()
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := write.WriteString(data); err != nil {
		t.Fatal(err)
	}
	if err := write.Close(); err != nil {
		t.Fatal(err)
	}
	fd, err := syscall.Dup(int(read.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	if err := read.Close(); err != nil {
		t.Fatal(err)
	}
	return fd
}

func setRequired(t *testing.T) {
	t.Setenv("CONTROL_PLANE_URL", "https://api.example.com")
	t.Setenv("WORKSPACE_ID", "ws-123")
}

func TestLoadCallbackTokenFromFD(t *testing.T) {
	setRequired(t)
	fd := handOver(t, "fd-token-123\n")
	// Both other sources are set: the descriptor wins over each.
	t.Setenv("CALLBACK_TOKEN", "env-token-legacy")
	t.Setenv("CALLBACK_TOKEN_FILE", "/nonexistent/callback-token")
	t.Setenv(EnvCallbackTokenFD, strconv.Itoa(fd))

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if cfg.CallbackToken != "fd-token-123" {
		t.Fatalf("CallbackToken=%q, want the token from the descriptor", cfg.CallbackToken)
	}
	// Read once and closed: a process the agent starts later cannot inherit it.
	if _, err := syscall.Dup(fd); err != syscall.EBADF {
		t.Fatalf("descriptor %d still open after Load (dup err %v)", fd, err)
	}
}

func TestLoadCallbackTokenFDFailsClosed(t *testing.T) {
	cases := []struct {
		name  string
		value func(t *testing.T) string
		want  string
	}{
		{"standard stream", func(*testing.T) string { return "2" }, "above 2"},
		{"not a number", func(*testing.T) string { return "three" }, "above 2"},
		{"empty pipe", func(t *testing.T) string { return strconv.Itoa(handOver(t, " \n")) }, "empty"},
		// A file, because this is more than a pipe holds before it is read.
		{"too long", func(t *testing.T) string {
			path := filepath.Join(t.TempDir(), "long")
			if err := os.WriteFile(path, []byte(strings.Repeat("x", maxCallbackTokenBytes+1)), 0o600); err != nil {
				t.Fatal(err)
			}
			fd, err := syscall.Open(path, syscall.O_RDONLY, 0)
			if err != nil {
				t.Fatal(err)
			}
			return strconv.Itoa(fd)
		}, "more than a token"},
		{"closed descriptor", func(t *testing.T) string {
			fd := handOver(t, "token")
			if err := syscall.Close(fd); err != nil {
				t.Fatal(err)
			}
			return strconv.Itoa(fd)
		}, "callback token descriptor"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			setRequired(t)
			// A fallback must not stand in for a hand-over that failed.
			t.Setenv("CALLBACK_TOKEN", "env-token-legacy")
			t.Setenv(EnvCallbackTokenFD, tc.value(t))
			_, err := Load()
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("Load error = %v, want one mentioning %q", err, tc.want)
			}
		})
	}
}
