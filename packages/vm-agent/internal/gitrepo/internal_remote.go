package gitrepo

import (
	"context"
	"log/slog"
	"net/url"
	"os/exec"
	"strings"
)

// InternalRemote accepts only credential-free HTTPS URLs issued by SAM.
func InternalRemote(raw string) *url.URL {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.Path == "" || u.RawQuery != "" || u.Fragment != "" || u.ForceQuery {
		return nil
	}
	return u
}

// ConfigureInternalRemote is local only. Leave existing remotes and branch
// tracking intact, including after a rebuild with a user-defined "sam".
func ConfigureInternalRemote(ctx context.Context, dir, raw string) {
	ConfigureInternalRemoteWith(raw, func(args ...string) (string, error) {
		out, err := exec.CommandContext(ctx, "/usr/bin/git", append([]string{"-C", dir}, args...)...).Output()
		return string(out), err
	})
}

// ConfigureInternalRemoteWith also supports an existing Docker volume where
// the live checkout can have different remotes from the host clone.
func ConfigureInternalRemoteWith(raw string, run func(...string) (string, error)) {
	if raw == "" {
		return
	}
	if InternalRemote(raw) == nil {
		slog.Warn("Invalid internal Git remote")
		return
	}
	git := func(args ...string) (string, error) {
		out, err := run(args...)
		return strings.TrimSuffix(out, "\n"), err
	}
	for _, name := range []string{"sam", "sam-internal"} {
		// git remote add refuses an existing name. Check all effective URLs,
		// including pushurl and insteadOf, before recommending the remote.
		_, _ = git("remote", "add", "--no-tags", name, raw)
		fetch, err := git("remote", "get-url", "--all", name)
		if err != nil || fetch != raw {
			continue
		}
		push, err := git("remote", "get-url", "--push", "--all", name)
		if err == nil && push == raw {
			return
		}
	}
	slog.Warn("Internal Git remote unavailable: check remote names and URL overrides")
}
