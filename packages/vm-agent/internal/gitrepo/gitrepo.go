package gitrepo

import (
	"net/url"
	"strings"
)

// NormalizeURL converts owner/repo shorthands into a GitHub HTTPS URL while
// preserving fully qualified HTTP(S) repository URLs.
func NormalizeURL(repo string) string {
	repo = strings.TrimSpace(repo)
	if strings.HasPrefix(repo, "http://") || strings.HasPrefix(repo, "https://") {
		if !strings.HasSuffix(repo, ".git") {
			return repo + ".git"
		}
		return repo
	}

	repo = strings.TrimPrefix(repo, "github.com/")
	repo = strings.TrimPrefix(repo, "https://github.com/")
	repo = strings.TrimPrefix(repo, "http://github.com/")
	repo = strings.TrimSuffix(repo, ".git")
	return "https://github.com/" + repo + ".git"
}

func IsGitHubRepo(repo string) bool {
	if strings.TrimSpace(repo) == "" {
		return false
	}
	normalized := NormalizeURL(repo)
	u, err := url.Parse(normalized)
	if err != nil {
		return false
	}
	return strings.EqualFold(u.Host, "github.com")
}

func IsGitHubCredentialHost(host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	return host == "github.com" || host == "api.github.com"
}

// IsArtifactsHost returns true if host is a Cloudflare Artifacts git host.
func IsArtifactsHost(host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	return host == "artifacts.cloudflare.net" ||
		strings.HasSuffix(host, ".artifacts.cloudflare.net")
}

// CloneFilterSpeedsUp reports whether a VM clones faster from host without old file contents. Only
// hosts where that was measured are listed (PR #3272). Cloudflare Artifacts honours the filter, but
// took 57-60 s instead of 29-50 s for the same repository. A host that was never measured gets a full
// clone, which is what it always got.
func CloneFilterSpeedsUp(host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	return host == "github.com" || host == "gitlab.com"
}

// IsKnownGitHost returns true if host is one SAM vends tokens for.
func IsKnownGitHost(host string) bool {
	return IsGitHubCredentialHost(host) || IsArtifactsHost(host)
}

// CloneWarnings extracts the bounded set of "warning:" lines from git
// clone output so silent behavior downgrades (e.g. a server ignoring
// --filter) are diagnosable without persisting full command output.
func CloneWarnings(output string) string {
	const maxWarningsBytes = 1024
	var lines []string
	for _, line := range strings.Split(output, "\n") {
		if strings.Contains(strings.ToLower(line), "warning:") {
			lines = append(lines, strings.TrimSpace(line))
		}
	}
	joined := strings.Join(lines, "; ")
	if len(joined) > maxWarningsBytes {
		joined = joined[:maxWarningsBytes]
	}
	return joined
}
