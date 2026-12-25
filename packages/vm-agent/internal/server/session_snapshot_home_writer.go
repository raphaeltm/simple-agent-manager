package server

import (
	"archive/tar"
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/klauspost/compress/zstd"
)

const (
	// snapshotCompressionZstd names the HOME archive encoding in prepare, the manifest and the
	// restore request. zstd, not gzip: Claude stores every image twice in one transcript line,
	// and only a window larger than an image finds the second copy.
	snapshotCompressionZstd = "zstd"
	// snapshotZstdWindowBytes is what every zstd decoder is expected to support (RFC 8878).
	snapshotZstdWindowBytes = 8 << 20
	// snapshotArchiveTrailerBytes is kept free for the end-of-archive marker finish writes.
	snapshotArchiveTrailerBytes = 1024 + 64
)

var zstdFrameMagic = []byte{0x28, 0xb5, 0x2f, 0xfd}

// errSnapshotArchiveFull means the current group does not fit. The caller rolls it back.
var errSnapshotArchiveFull = errors.New("snapshot archive limit reached")

// errSnapshotArchiveEntries means the group would take the archive past the entry count a restore accepts.
var errSnapshotArchiveEntries = errors.New("snapshot archive entry limit reached")

// snapshotArchiveWriter writes a tar in groups. Each group is its own zstd frame (or plain tar
// blocks), so a group that does not fit can be cut off again without touching what came before.
// limit counts real output bytes, so it includes tar headers and padding.
type snapshotArchiveWriter struct {
	file       *os.File
	size       int64 // bytes in file, including the open group
	limit      int64
	rawLimit   int64 // uncompressed file contents
	fileLimit  int64 // one uncompressed file
	maxEntries int
	encoder    *zstd.Encoder // nil for a plain tar
	tar        *tar.Writer
	raw        int64
	entries    int
	groupSize  int64
	groupRaw   int64
	groupCount int
}

func newSnapshotArchiveWriter(limits snapshotHomeLimits) (*snapshotArchiveWriter, error) {
	w := &snapshotArchiveWriter{limit: limits.archiveBytes, rawLimit: limits.contentBytes, fileLimit: limits.fileBytes, maxEntries: defaultSnapshotMaxArchiveEntries}
	if limits.compression == snapshotCompressionZstd {
		encoder, err := zstd.NewWriter(nil, zstd.WithWindowSize(snapshotZstdWindowBytes),
			zstd.WithEncoderLevel(zstd.SpeedDefault), zstd.WithEncoderConcurrency(1), zstd.WithLowerEncoderMem(true))
		if err != nil {
			return nil, err
		}
		w.encoder = encoder
	}
	file, err := os.CreateTemp("", "sam-session-home-*.tar")
	if err != nil {
		return nil, err
	}
	w.file = file
	return w, nil
}

// Write receives encoded bytes and enforces the output limit.
func (w *snapshotArchiveWriter) Write(p []byte) (int, error) {
	if w.size+int64(len(p)) > w.limit-snapshotArchiveTrailerBytes {
		return 0, errSnapshotArchiveFull
	}
	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}

func (w *snapshotArchiveWriter) begin() {
	w.groupSize, w.groupRaw, w.groupCount = w.size, w.raw, w.entries
	if w.encoder == nil {
		w.tar = tar.NewWriter(w)
		return
	}
	w.encoder.Reset(w)
	w.tar = tar.NewWriter(w.encoder)
}

func (w *snapshotArchiveWriter) add(name string, header *tar.Header, body io.Reader) error {
	if w.entries >= w.maxEntries {
		return errSnapshotArchiveEntries
	}
	// Checked again here because a file can grow after it was listed.
	if header.Size > w.fileLimit || w.raw+header.Size > w.rawLimit {
		return errSnapshotArchiveFull
	}
	clean := &tar.Header{Name: name, Mode: header.Mode & 0o777, ModTime: header.ModTime, Typeflag: tar.TypeDir}
	if header.Typeflag != tar.TypeDir {
		clean.Typeflag, clean.Size = tar.TypeReg, header.Size
	}
	if err := w.tar.WriteHeader(clean); err != nil {
		return err
	}
	if clean.Size > 0 {
		if _, err := io.Copy(w.tar, body); err != nil {
			return err
		}
	}
	w.entries++
	w.raw += clean.Size
	return nil
}

// commit ends the group. The tar stays open-ended: only finish writes the end marker.
func (w *snapshotArchiveWriter) commit() error {
	if err := w.tar.Flush(); err != nil {
		return err
	}
	if w.encoder != nil {
		return w.encoder.Close()
	}
	return nil
}

func (w *snapshotArchiveWriter) rollback() error {
	w.size, w.raw, w.entries = w.groupSize, w.groupRaw, w.groupCount
	if err := w.file.Truncate(w.size); err != nil {
		return err
	}
	_, err := w.file.Seek(w.size, io.SeekStart)
	return err
}

// finish writes the end marker and returns the archive path.
func (w *snapshotArchiveWriter) finish() (string, error) {
	w.limit += snapshotArchiveTrailerBytes
	w.begin()
	err := w.tar.Close()
	if err == nil && w.encoder != nil {
		err = w.encoder.Close()
	}
	if closeErr := w.file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(w.file.Name())
		return "", err
	}
	return w.file.Name(), nil
}

func (w *snapshotArchiveWriter) discard() {
	_ = w.file.Close()
	_ = os.Remove(w.file.Name())
}

// openSnapshotHomeArchive reads a HOME archive, compressed or not. Archives saved before
// compression are plain tars and must keep restoring.
func openSnapshotHomeArchive(path string) (*tar.Reader, func(), error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	buffered := bufio.NewReaderSize(file, 256*1024)
	magic, _ := buffered.Peek(len(zstdFrameMagic))
	if !bytes.Equal(magic, zstdFrameMagic) {
		return tar.NewReader(buffered), func() { _ = file.Close() }, nil
	}
	decoder, err := zstd.NewReader(buffered, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxWindow(snapshotZstdWindowBytes), zstd.WithDecoderLowmem(true))
	if err != nil {
		_ = file.Close()
		return nil, nil, fmt.Errorf("open compressed snapshot archive: %w", err)
	}
	return tar.NewReader(decoder), func() { decoder.Close(); _ = file.Close() }, nil
}
