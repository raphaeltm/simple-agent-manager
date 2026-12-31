package machine

import (
	"errors"
	"slices"
	"testing"
)

func TestDNFVersionlocksRefuseBeforeAnyTransaction(t *testing.T) {
	for name, tc := range map[string]struct {
		text     string
		packages []string
	}{
		"recorded native list": {dnfFixture(t, "dnf5-fedora43-versionlocks"), []string{"docker-cli", "moby-engine"}},
		"partial lock":         {"Package name: docker-cli\nevr = 0:28.4.0-1.fc43\n", []string{"docker-cli"}},
		"range rule":           {"Package name: moby-*\nevr >= 0:28\nevr < 0:30\n", []string{"moby-engine", "moby-filesystem"}},
		"exclusion rule":       {"Package name: containerd\nevr != 0:2.2.10-1.fc43\n", []string{"containerd"}},
		"question glob":        {"Package name: run?\nevr = 2:1.3.1-1.fc43\n", []string{"runc"}},
	} {
		t.Run(name, func(t *testing.T) {
			f := fedoraHost(t)
			f.locks = tc.text
			got := f.tools().updateDocker(t.Context())
			if got.Problem != problemHeld || !slices.Equal(got.Packages, tc.packages) || len(f.confirmCalls) != 0 || f.docker != "28.4.0" {
				t.Fatalf("%+v calls=%d", got, len(f.confirmCalls))
			}
		})
	}
}

func TestDNFVersionlockInspectionFailuresChangeNothing(t *testing.T) {
	for name, text := range map[string]string{
		"unknown output":                 "unexpected native format",
		"missing condition":              "Package name: moby-engine\n",
		"invalid condition":              "Package name: moby-engine\nevr = 1 # invalid\n",
		"shell negation":                 "Package name: [!x]*\nevr = 1\n",
		"POSIX class":                    "Package name: [[:alpha:]]*\nevr = 1\n",
		"malformed pattern":              "Package name: moby-[\nevr = 1\n",
		"unescaped comment continuation": "# first line\nunrecognized continuation\nPackage name: moby-engine\nevr = 1\n",
	} {
		t.Run(name, func(t *testing.T) {
			f := fedoraHost(t)
			f.locks = text
			got := f.tools().updateDocker(t.Context())
			if got.Problem != problemPackageManager || len(f.confirmCalls) != 0 || f.docker != "28.4.0" {
				t.Fatalf("%+v calls=%d", got, len(f.confirmCalls))
			}
		})
	}
	t.Run("native command failure", func(t *testing.T) {
		f := fedoraHost(t)
		f.failure["versionlock"] = errors.New("private native error")
		got := f.tools().updateDocker(t.Context())
		if got.Problem != problemPackageManager || len(f.confirmCalls) != 0 {
			t.Fatalf("%+v", got)
		}
	})
}

func TestDNFUnrelatedVersionlockDoesNotBlockDocker(t *testing.T) {
	f := fedoraHost(t)
	f.locks = "# Owner kernel policy\nPackage name: kernel*\nevr = 0:6.16.0-1.fc43\n"
	if got := f.tools().updateDocker(t.Context()); got.Status != toolUpdated {
		t.Fatalf("%+v", got)
	}
}
