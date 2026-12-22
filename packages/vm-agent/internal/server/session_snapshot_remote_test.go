package server

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

func TestSnapshotRemoteProbeBoundsInheritedPipesAfterCancellation(t *testing.T) {
	// Model ssh/upload-pack outliving Git while retaining its output descriptors.
	gitPath := filepath.Join(t.TempDir(), "git-probe")
	if err := os.WriteFile(gitPath, []byte("#!/bin/sh\nsleep 2 &\nwait\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	previous := standaloneGitBinaryPath
	standaloneGitBinaryPath = gitPath
	defer func() { standaloneGitBinaryPath = previous }()
	server := &Server{config: &config.Config{SessionSnapshotProgressReportTimeout: 20 * time.Millisecond}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := snapshotRemoteAdvertisement(ctx, t.TempDir(), server, nil)
	if err == nil {
		t.Fatal("probe succeeded after cancellation")
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("probe waited for inherited pipes: %s", elapsed)
	}
}
