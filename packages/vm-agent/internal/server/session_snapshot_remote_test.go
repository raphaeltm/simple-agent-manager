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

func TestSnapshotHistoryRefreshBoundsInheritedPipesAfterCancellation(t *testing.T) {
	for _, runtime := range []string{"standalone", "container"} {
		t.Run(runtime, func(t *testing.T) {
			repo, remote := initSnapshotRemoteRepo(t)
			// Fetch must need an object absent from the source checkout. Git can
			// otherwise satisfy an explicit SHA fetch without starting a transport.
			peer := cloneSnapshotRemote(t, remote)
			runGit(t, peer, "config", "user.name", "Snapshot fixture")
			runGit(t, peer, "config", "user.email", "snapshot@localhost")
			mustWriteSnapshotFile(t, peer, "advance.txt", "remote-only work")
			runGit(t, peer, "add", "advance.txt")
			runGit(t, peer, "commit", "-m", "advance remote")
			runGit(t, peer, "push", "origin", "main")
			tip := gitOutput(t, peer, "rev-parse", "HEAD")
			wrapper := filepath.Join(t.TempDir(), "upload-pack")
			if err := os.WriteFile(wrapper, []byte("#!/bin/sh\nprintf started > \"$1/refresh-started\"\nsleep 10 &\nwait\n"), 0o700); err != nil {
				t.Fatal(err)
			}
			runGit(t, repo, "config", "remote.origin.uploadpack", wrapper)
			input := standaloneSnapshotGitWithInput(repo)
			if runtime == "container" {
				server := &Server{config: &config.Config{Role: config.RoleStandalone, SessionSnapshotProgressReportTimeout: 20 * time.Millisecond}}
				input = server.containerSnapshotGitWithInput(&containerSnapshotTarget{workDir: repo})
			}
			ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer cancel()
			start := time.Now()
			if err := refreshSnapshotPublishedHistory(ctx, input, []string{tip}); err == nil {
				t.Fatal("history refresh succeeded after cancellation")
			}
			if _, err := os.Stat(filepath.Join(remote, "refresh-started")); err != nil {
				t.Fatalf("refresh never reached its transport: %v", err)
			}
			// The ordinary standalone constructor has the shared five-second
			// drain default; a retained descendant must not extend that to 10 s.
			if elapsed := time.Since(start); elapsed > config.DefaultSessionSnapshotProgressReportTimeout+2*time.Second {
				t.Fatalf("refresh waited for inherited pipes: %s", elapsed)
			}
		})
	}
}
