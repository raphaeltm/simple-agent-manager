package cache

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

const maxLinkResponseBytes = 64 << 10

// errRefused marks a request the control plane will refuse again for the same image.
var errRefused = errors.New("refused by the control plane")

type remoteObject struct {
	URL       string `json:"url"`
	ETag      string `json:"etag"`
	SizeBytes int64  `json:"sizeBytes"`
}

func (s *Store) downloadLink(ctx context.Context, scope Scope) (enabled bool, object *remoteObject, err error) {
	var response struct {
		Enabled  bool          `json:"enabled"`
		Download *remoteObject `json:"download"`
	}
	err = s.askForLink(ctx, scope, "download-url", map[string]any{"architecture": runtime.GOARCH}, &response)
	if err != nil || !response.Enabled {
		return false, nil, err
	}
	if o := response.Download; o != nil && (o.URL == "" || o.ETag == "" || o.SizeBytes <= 0) {
		return false, nil, errors.New("cache download link is incomplete")
	}
	return true, response.Download, nil
}

func (s *Store) uploadLink(ctx context.Context, scope Scope, sizeBytes int64) (enabled bool, link string, err error) {
	var response struct {
		Enabled   bool   `json:"enabled"`
		UploadURL string `json:"uploadUrl"`
	}
	body := map[string]any{"architecture": runtime.GOARCH, "sizeBytes": sizeBytes}
	if err = s.askForLink(ctx, scope, "upload-url", body, &response); err != nil || !response.Enabled {
		return false, "", err
	}
	if response.UploadURL == "" {
		return false, "", errors.New("cache upload link is missing")
	}
	return true, response.UploadURL, nil
}

func (s *Store) askForLink(ctx context.Context, scope Scope, action string, body, response any) error {
	token := strings.TrimSpace(s.opts.NodeToken())
	if token == "" {
		return errors.New("no node callback token for the devcontainer cache")
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	endpoint := fmt.Sprintf("%s/api/nodes/%s/workspaces/%s/devcontainer-cache/%s",
		strings.TrimRight(s.opts.ControlPlaneURL, "/"), url.PathEscape(s.opts.NodeID),
		url.PathEscape(scope.WorkspaceID), action)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("Content-Type", "application/json")
	reply, err := s.api.Do(request)
	if err != nil {
		return fmt.Errorf("ask for a devcontainer cache link: %w", err)
	}
	defer reply.Body.Close()
	if reply.StatusCode == http.StatusBadRequest {
		return fmt.Errorf("devcontainer cache %s: %w", action, errRefused)
	}
	if reply.StatusCode != http.StatusOK {
		// The body is not quoted: it could contain a link.
		return fmt.Errorf("devcontainer cache %s returned HTTP %d", action, reply.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(reply.Body, maxLinkResponseBytes)).Decode(response); err != nil {
		return fmt.Errorf("devcontainer cache %s returned an unreadable answer", action)
	}
	return nil
}

func newTransferClient(timeout, responseHeaderTimeout time.Duration) *http.Client {
	client := config.NewSnapshotArtifactUploadClient(timeout, responseHeaderTimeout)
	// A presigned link is for one host. Never carry the request anywhere else.
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return client
}

// fetchArchive streams the stored archive into dir. It never holds the archive twice on disk.
func (s *Store) fetchArchive(ctx context.Context, object *remoteObject, dir string) (archiveInfo, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, object.URL, nil)
	if err != nil {
		return archiveInfo{}, errors.New("cache download link is not a valid URL")
	}
	request.Header.Set("Accept-Encoding", "identity")
	reply, err := s.download.Do(request)
	if err != nil {
		return archiveInfo{}, transferError(ctx, "download", err)
	}
	defer reply.Body.Close()
	if reply.StatusCode != http.StatusOK {
		return archiveInfo{}, fmt.Errorf("cache download returned HTTP %d", reply.StatusCode)
	}
	// Another node may replace the object between the link and the download.
	if reply.ContentLength != object.SizeBytes || reply.Header.Get("ETag") != object.ETag {
		return archiveInfo{}, errors.New("cache object changed during the download")
	}
	body := &trackedReader{reader: io.LimitReader(reply.Body, object.SizeBytes)}
	archive, err := extractArchive(body, object.SizeBytes, dir)
	if body.err != nil {
		return archiveInfo{}, transferError(ctx, "download", body.err)
	}
	return archive, err
}

// putArchive uploads exactly size bytes and returns the stored object's ETag.
func (s *Store) putArchive(ctx context.Context, link string, file *os.File, size int64) (string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPut, link, io.NewSectionReader(file, 0, size))
	if err != nil {
		return "", errors.New("cache upload link is not a valid URL")
	}
	request.ContentLength = size
	reply, err := s.upload.Do(request)
	if err != nil {
		return "", transferError(ctx, "upload", err)
	}
	defer reply.Body.Close()
	if reply.StatusCode != http.StatusOK {
		return "", fmt.Errorf("cache upload returned HTTP %d", reply.StatusCode)
	}
	return reply.Header.Get("ETag"), nil
}

// transferError describes a failed transfer without its URL. http.Client puts the whole link,
// signature included, into its errors.
func transferError(ctx context.Context, operation string, err error) error {
	var urlErr *url.Error
	if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &urlErr) && urlErr.Timeout()) {
		return fmt.Errorf("cache %s timed out", operation)
	}
	for errors.As(err, &urlErr) {
		err = urlErr.Err
		urlErr = nil
	}
	var dnsErr *net.DNSError
	var errno syscall.Errno
	switch {
	case errors.As(err, &dnsErr):
		return fmt.Errorf("cache %s failed: the object store's name was not found", operation)
	case errors.As(err, &errno):
		return fmt.Errorf("cache %s failed: %s", operation, errno.Error())
	}
	return fmt.Errorf("cache %s failed (%T)", operation, err)
}

// trackedReader remembers a read failure, to tell a broken connection from a broken archive.
type trackedReader struct {
	reader io.Reader
	err    error
}

func (r *trackedReader) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	if err != nil && err != io.EOF {
		r.err = err
	}
	return n, err
}
