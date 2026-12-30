package machine

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
)

const rpmInstalledFormat = "%{NAME} %{EPOCHNUM}:%{VERSION}-%{RELEASE} %{ARCH}\n"

var errDNFInstalledPlan = errors.New("installed RPMs do not match the confirmed transaction")

// A successful native exit can mean a test transaction. Verify every planned package,
// including companions whose version is not exposed by the running Docker daemon.
func (h hostTools) verifyRPMDocker(ctx context.Context, plan []dnfChange) error {
	post, cancel := context.WithTimeout(context.WithoutCancel(ctx), toolAnswerTimeout)
	defer cancel()
	text, err := h.run(post, "rpm", "-qa", "--qf", rpmInstalledFormat)
	if err != nil {
		return err
	}
	if len(text) > dnfPlanMaxBytes {
		return errDNFInstalledPlan
	}
	installed := make(map[string][]string)
	for line := range strings.Lines(strings.TrimSpace(text)) {
		fields := strings.Fields(line)
		if len(fields) != 3 || !rpmName.MatchString(fields[0]) {
			return errDNFInstalledPlan
		}
		// Unrelated legacy pseudo-packages can have no architecture. They cannot
		// satisfy a compiled Docker package tuple and need no interpretation here.
		if !slices.Contains(dockerRPMPackages, fields[0]) {
			continue
		}
		if !rpmName.MatchString(fields[2]) {
			return errDNFInstalledPlan
		}
		version, ok := rpmEVR(fields[1])
		if !ok {
			return errDNFInstalledPlan
		}
		key := fields[0] + "/" + fields[2]
		installed[key] = append(installed[key], version)
	}
	for _, change := range plan {
		if change.action == "Replacing" {
			continue
		}
		version, ok := rpmEVR(change.version)
		actual := installed[change.name+"/"+change.arch]
		if !ok || len(actual) != 1 || actual[0] != version {
			return errDNFInstalledPlan
		}
	}
	return nil
}

func rpmEVR(version string) (string, bool) {
	if !rpmVersion.MatchString(version) {
		return "", false
	}
	epoch, rest, found := strings.Cut(version, ":")
	if !found {
		return "0:" + version, true
	}
	value, err := strconv.ParseUint(epoch, 10, 64)
	if err != nil || rest == "" || strings.Contains(rest, ":") {
		return "", false
	}
	return strconv.FormatUint(value, 10) + ":" + rest, true
}
