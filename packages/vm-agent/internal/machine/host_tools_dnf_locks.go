package machine

import (
	"errors"
	"path"
	"regexp"
	"slices"
	"strings"
)

var errDNFVersionlocks = errors.New("unrecognized native versionlock list")

// Native list and transactions resolve the same configuration, including installroot.
// This is dnf5's human output, not the TOML file. Do not invent an enabled flag.
// Refuse any matching rule conservatively, including ranges and exclusion-only rules.
func dnfLockedPackages(text string, installed []string) ([]string, error) {
	if len(text) > dnfPlanMaxBytes {
		return nil, errDNFVersionlocks
	}
	var patterns []string
	hasCondition := true
	for line := range strings.Lines(text) {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if name, found := strings.CutPrefix(line, "Package name: "); found {
			// Only literals, '*' and '?' are interpreted. Reject other shell glob syntax
			// rather than silently missing a lock through a different glob implementation.
			if !hasCondition || len(name) > 255 || !dnfLockPattern.MatchString(name) {
				return nil, errDNFVersionlocks
			}
			patterns = append(patterns, name)
			hasCondition = false
			continue
		}
		if len(patterns) == 0 || !dnfLockCondition.MatchString(line) {
			return nil, errDNFVersionlocks
		}
		hasCondition = true
	}
	if !hasCondition {
		return nil, errDNFVersionlocks
	}
	var held []string
	for _, name := range installed {
		for _, pattern := range patterns {
			match, err := path.Match(pattern, name)
			if err != nil {
				return nil, errDNFVersionlocks
			}
			if match {
				held = append(held, name)
				break
			}
		}
	}
	slices.Sort(held)
	return slices.Compact(held), nil
}

var (
	dnfLockPattern   = regexp.MustCompile(`^[0-9A-Za-z+._*?-]+$`)
	dnfLockCondition = regexp.MustCompile(`^(epoch|evr|arch) (==|=|<=|<|>=|>|!=|<>) [0-9A-Za-z.+:~^_?*\[\]!-]+$`)
)
