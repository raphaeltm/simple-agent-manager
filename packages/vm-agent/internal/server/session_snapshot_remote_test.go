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
	if err := os.WriteFile(gitPath, []byte("#!/bin/sh\nprintf started > \"$1/probe-started\"\nsleep 2 &\nwait\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	repo, remote := initSnapshotRemoteRepo(t)
	runGit(t, repo, "config", "remote.origin.uploadpack", gitPath)
	server := &Server{config: &config.Config{SessionSnapshotProgressReportTimeout: 20 * time.Millisecond}}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := snapshotRemoteAdvertisement(ctx, repo, server, nil)
	if err == nil {
		t.Fatal("probe succeeded after cancellation")
	}
	if _, markerErr := os.Stat(filepath.Join(remote, "probe-started")); markerErr != nil {
		t.Fatalf("probe never reached its transport: %v", markerErr)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("probe waited for inherited pipes: %s", elapsed)
	}
}
