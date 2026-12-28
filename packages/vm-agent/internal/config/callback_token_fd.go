package config

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
)

// EnvCallbackTokenFD names the inherited descriptor a launcher hands the agent's credential over
// on, instead of the environment (accountLauncher.Start in internal/machine).
const EnvCallbackTokenFD = "CALLBACK_TOKEN_FD"

// readCallbackTokenFD reads the credential from an inherited descriptor and closes it, so a
// process this agent starts later cannot read it from there. Descriptors 0-2 are refused: they are
// the agent's standard streams, never a hand-over.
func readCallbackTokenFD(value string) (string, error) {
	fd, err := strconv.Atoi(value)
	if err != nil || fd < 3 {
		return "", fmt.Errorf("%s must name an inherited descriptor above 2, got %q", EnvCallbackTokenFD, value)
	}
	file := os.NewFile(uintptr(fd), "callback-token")
	if file == nil {
		return "", fmt.Errorf("%s %d is not a valid descriptor", EnvCallbackTokenFD, fd)
	}
	data, readErr := io.ReadAll(io.LimitReader(file, maxCallbackTokenBytes+1))
	closeErr := file.Close()
	if readErr != nil {
		return "", fmt.Errorf("read callback token descriptor: %w", readErr)
	}
	if closeErr != nil {
		return "", fmt.Errorf("close callback token descriptor: %w", closeErr)
	}
	if len(data) > maxCallbackTokenBytes {
		return "", errors.New("callback token descriptor holds more than a token")
	}
	token := strings.TrimSpace(string(data))
	if token == "" {
		return "", errors.New("callback token descriptor is empty")
	}
	return token, nil
}

// maxCallbackTokenBytes bounds what is read from CALLBACK_TOKEN_FD. Callback tokens are JWTs of
// about a kilobyte and slot secrets are shorter; anything this long is not a token.
const maxCallbackTokenBytes = 64 << 10

// loadCallbackToken reads the agent's control-plane credential. CALLBACK_TOKEN_FD names a
// descriptor the launcher handed over (a pipe on a person's Mac), read once and closed, so the
// credential is not in the environment the agent started with. CALLBACK_TOKEN_FILE is its path on
// VM nodes; CALLBACK_TOKEN carries it everywhere else.
func loadCallbackToken() (string, error) {
	if fd := strings.TrimSpace(os.Getenv(EnvCallbackTokenFD)); fd != "" {
		return readCallbackTokenFD(fd)
	}
	tokenFile := strings.TrimSpace(os.Getenv("CALLBACK_TOKEN_FILE"))
	if tokenFile == "" {
		return getEnv("CALLBACK_TOKEN", ""), nil
	}

	data, err := os.ReadFile(tokenFile)
	if err != nil {
		return "", fmt.Errorf("read callback token file: %w", err)
	}

	token := strings.TrimSpace(string(data))
	if token == "" {
		return "", errors.New("callback token file is empty")
	}

	return token, nil
}
