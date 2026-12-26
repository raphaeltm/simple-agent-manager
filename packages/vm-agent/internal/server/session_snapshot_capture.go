package server

import (
	"context"
	"fmt"
	"os"
	"time"
)

type snapshotArtifactCapture struct {
	server            *Server
	target            *containerSnapshotTarget
	workDir, token    string
	prepare           *snapshotPrepareResponse
	threshold, budget int64 // budget is what is left for both artifacts
	homeLimits        snapshotHomeLimits
	home              *snapshotHomeArchiver
	idleTimeout       time.Duration
	progress          *snapshotProgressReporter
	manifest          *snapshotManifest
	// failedPhase is the first lifecycle phase whose artifact failed. It names the failed
	// step in the sleep/wake trace of a degraded capture.
	failedPhase string
}

func (c *snapshotArtifactCapture) noteFailure(phase string) {
	if c.failedPhase == "" {
		c.failedPhase = phase
	}
}

// uploadArtifact uploads one artifact while reporting progress. Nothing else reports while
// the PUT streams or waits for the object store's response headers, and the control plane
// abandons a capture that reports nothing for 2 minutes (rule 78 §5).
func (c *snapshotArtifactCapture) uploadArtifact(ctx context.Context, legacyPath, directPath, filePath, step string) (int64, string, error) {
	stop := c.progress.heartbeat(ctx, step)
	defer stop()
	return c.server.uploadSessionSnapshotArtifact(ctx, legacyPath, directPath, filePath, c.token, c.idleTimeout)
}

func (c *snapshotArtifactCapture) captureWIP(ctx context.Context) bool {
	nextLifecyclePhase(ctx, "wip_capture")
	stop := c.progress.heartbeat(ctx, "wip-capturing")
	defer stop()
	var err error
	var baseCommit, wipPath string
	var wipSkipped []snapshotSkippedEntry
	var gitState snapshotGitState
	if c.target == nil {
		baseCommit, wipPath, wipSkipped, err = c.server.createWIPBundleWithGitState(ctx, c.workDir, c.threshold, &gitState)
	} else {
		baseCommit, wipPath, wipSkipped, err = c.server.createContainerWIPBundleWithGitState(ctx, c.target, c.threshold, c.budget, c.progress.Report, &gitState)
	}
	c.manifest.BaseCommit = baseCommit
	if baseCommit != "" && err == nil {
		if c.target == nil {
			err = validateCapturedSnapshotGitState(ctx, c.server.standaloneSnapshotGit(c.workDir), gitState)
		} else {
			err = validateCapturedSnapshotGitState(ctx, func(ctx context.Context, env []string, args ...string) (string, error) {
				return c.server.containerGit(ctx, c.target, env, args...)
			}, gitState)
		}
		if err == nil {
			c.manifest.Git = gitState.Git
		}
	}
	c.manifest.Skipped = append(c.manifest.Skipped, wipSkipped...)
	wipCaptureFailed := err != nil
	if err != nil {
		c.noteFailure("wip_capture")
		c.manifest.Skipped = append(c.manifest.Skipped, snapshotSkippedEntry{Path: c.workDir, Reason: err.Error()})
		if wipPath != "" {
			_ = os.Remove(wipPath)
			wipPath = ""
		}
	}

	if wipPath != "" {
		info, statErr := os.Stat(wipPath)
		if statErr != nil || info.Size() > c.budget {
			reason := fmt.Sprintf("snapshot WIP artifact exceeds remaining budget: %d", c.budget)
			if statErr != nil {
				reason = statErr.Error()
			}
			c.noteFailure("wip_capture")
			c.manifest.Skipped = append(c.manifest.Skipped, snapshotSkippedEntry{Path: c.workDir, Reason: reason})
			_ = os.Remove(wipPath)
			return true
		}
		nextLifecyclePhase(ctx, "wip_upload")
		size, sha, uploadErr := c.uploadArtifact(ctx, c.prepare.Upload.WIP, c.prepare.DirectUpload.WIP, wipPath, "wip-uploading")
		_ = os.Remove(wipPath)
		if uploadErr != nil {
			wipCaptureFailed = true
			c.noteFailure("wip_upload")
			c.manifest.Skipped = append(c.manifest.Skipped, snapshotSkippedEntry{Path: c.workDir, Reason: uploadErr.Error()})
		} else {
			c.manifest.Artifacts["wip"] = snapshotArtifact{SizeBytes: size, SHA256: sha}
			c.budget -= size
		}
		c.progress.Report(ctx, "wip-upload")
	}
	return wipCaptureFailed
}

// captureHomeState saves the agent's conversation and harness state. It runs before the WIP
// bundle, so a rejected or unexpectedly large bundle cannot take that state's room.
func (c *snapshotArtifactCapture) captureHomeState(ctx context.Context) {
	nextLifecyclePhase(ctx, "home_capture")
	stop := c.progress.heartbeat(ctx, "home-copy")
	defer stop()
	var source snapshotHomeSource = localSnapshotHomeSource{homeDir: os.UserHomeDir}
	if c.target != nil {
		source = containerSnapshotHomeSource{server: c.server, target: c.target}
	}
	home, err := newSnapshotHomeArchiver(source, c.homeLimits)
	if err == nil {
		err = home.captureRequired(ctx)
		c.manifest.Skipped = append(c.manifest.Skipped, home.takeSkipped()...)
	}
	if err != nil {
		if home != nil {
			home.discard()
		}
		c.failHome("home_capture", err)
		return
	}
	c.home = home
	c.budget -= home.size()
}

// finishHome fills the room the WIP bundle left with optional files and uploads the archive.
func (c *snapshotArtifactCapture) finishHome(ctx context.Context) (failed bool) {
	if c.home == nil {
		return true
	}
	nextLifecyclePhase(ctx, "home_capture")
	path, contents, err := c.addOptionalHome(ctx)
	if err != nil {
		c.failHome("home_capture", err)
		return true
	}
	defer os.Remove(path)
	nextLifecyclePhase(ctx, "home_upload")
	size, sha, err := c.uploadArtifact(ctx, c.prepare.Upload.Home, c.prepare.DirectUpload.Home, path, "home-uploading")
	c.progress.Report(ctx, "home-upload")
	if err != nil {
		c.failHome("home_upload", err)
		return true
	}
	artifact := snapshotArtifact{SizeBytes: size, SHA256: sha, Compression: c.homeLimits.compression}
	if artifact.Compression != "" {
		artifact.UncompressedBytes = contents
	}
	c.manifest.Artifacts["home"] = artifact
	return false
}

func (c *snapshotArtifactCapture) addOptionalHome(ctx context.Context) (path string, contents int64, err error) {
	stop := c.progress.heartbeat(ctx, "home-copy")
	defer stop()
	if err := c.home.captureOptional(ctx, c.budget+c.home.size()); err != nil {
		c.home.discard()
		return "", 0, err
	}
	c.manifest.Skipped = append(c.manifest.Skipped, c.home.takeSkipped()...)
	applySnapshotLeftOut(c.manifest, c.home.leftOut)
	return c.home.finish()
}

func (c *snapshotArtifactCapture) failHome(phase string, err error) {
	c.noteFailure(phase)
	c.manifest.Skipped = append(c.manifest.Skipped, snapshotSkippedEntry{Path: "$HOME", Reason: err.Error()})
}
