package server

import (
	"context"
	"testing"
)

func plainHomeLimits(fileBytes, totalBytes int64) snapshotHomeLimits {
	return snapshotHomeLimits{archiveBytes: totalBytes, contentBytes: totalBytes, fileBytes: fileBytes}
}

func zstdHomeLimits(archiveBytes, contentBytes int64) snapshotHomeLimits {
	return snapshotHomeLimits{compression: snapshotCompressionZstd, archiveBytes: archiveBytes, contentBytes: contentBytes, fileBytes: contentBytes}
}

type savedTestHome struct {
	path    string
	skipped []snapshotSkippedEntry
	leftOut []snapshotLeftOutEntry
}

// saveTestHome runs the real capture sequence of snapshotArtifactCapture without a WIP bundle.
func saveTestHome(ctx context.Context, source snapshotHomeSource, limits snapshotHomeLimits) (savedTestHome, error) {
	archiver, err := newSnapshotHomeArchiver(source, limits, snapshotConversation{})
	if err != nil {
		return savedTestHome{}, err
	}
	if err := archiver.captureRequired(ctx); err != nil {
		archiver.discard()
		return savedTestHome{}, err
	}
	if err := archiver.captureOptional(ctx, limits.archiveBytes); err != nil {
		archiver.discard()
		return savedTestHome{}, err
	}
	path, _, err := archiver.finish()
	manifest := snapshotManifest{Skipped: archiver.skipped}
	applySnapshotOmittedEntries(&manifest)
	applySnapshotLeftOut(&manifest, archiver.leftOut)
	return savedTestHome{path: path, skipped: manifest.Skipped, leftOut: manifest.LeftOut}, err
}

// homeOnlySource keeps the harness roots and attached files of the machine running the tests out.
type homeOnlySource struct{ localSnapshotHomeSource }

func (s homeOnlySource) roots(context.Context) ([]snapshotArchiveRoot, error) {
	home, err := s.homeDir()
	return []snapshotArchiveRoot{{path: home}}, err
}

func localTestHome(home string) homeOnlySource {
	return homeOnlySource{localSnapshotHomeSource{homeDir: func() (string, error) { return home, nil }}}
}

func mustSaveTestHome(t *testing.T, source snapshotHomeSource, limits snapshotHomeLimits) savedTestHome {
	t.Helper()
	saved, err := saveTestHome(context.Background(), source, limits)
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func leftOutPaths(entries []snapshotLeftOutEntry) []string {
	paths := make([]string, len(entries))
	for index, entry := range entries {
		paths[index] = entry.Path
	}
	return paths
}
