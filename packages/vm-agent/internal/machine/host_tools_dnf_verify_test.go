package machine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"testing"
)

func TestDNFFailureDiagnosticDoesNotLogNativeError(t *testing.T) {
	var output bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&output, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	f := fedoraHost(t)
	f.failure["download"] = errors.New("CANARY_PRIVATE_REPOSITORY_DIAGNOSTIC")
	if got := f.tools().updateDocker(t.Context()); got.Problem != problemSources {
		t.Fatalf("%+v", got)
	}
	if strings.Contains(output.String(), "CANARY_PRIVATE") {
		t.Fatal("native diagnostic leaked into journal")
	}
	var entry map[string]any
	if err := json.Unmarshal(output.Bytes(), &entry); err != nil {
		t.Fatal(err)
	}
	if entry["phase"] != "download" || entry["reason"] != "confirmation_protocol" || entry["problem"] != problemSources {
		t.Fatalf("safe diagnostic missing: %+v", entry)
	}
}

func TestDNFInstalledPlanMustMatchEveryRPM(t *testing.T) {
	for name, change := range map[string]func(*fakeDNFHost){
		"test transaction installs nothing": func(f *fakeDNFHost) { f.after = f.docker; f.rpmAfter = "moby-engine 0:28.4.0-1.fc43 x86_64\n" },
		"missing dependency": func(f *fakeDNFHost) {
			f.rpmAfter = strings.ReplaceAll(f.rpmAfter, "containerd 0:2.2.10-1.fc43 x86_64\n", "")
		},
		"wrong release": func(f *fakeDNFHost) { f.rpmAfter = strings.ReplaceAll(f.rpmAfter, "29.9.3-1.fc43", "29.9.3-2.fc43") },
		"wrong epoch":   func(f *fakeDNFHost) { f.rpmAfter = strings.ReplaceAll(f.rpmAfter, "runc 2:", "runc 0:") },
		"wrong architecture": func(f *fakeDNFHost) {
			f.rpmAfter = strings.ReplaceAll(f.rpmAfter, "moby-filesystem 0:29.9.3-1.fc43 noarch", "moby-filesystem 0:29.9.3-1.fc43 x86_64")
		},
		"query fails":                    func(f *fakeDNFHost) { f.failure["rpm after"] = errors.New("private repository diagnostic") },
		"malformed inventory":            func(f *fakeDNFHost) { f.rpmAfter += "unrecognized inventory\n" },
		"conflicting installed versions": func(f *fakeDNFHost) { f.rpmAfter += "moby-engine 0:28.4.0-1.fc43 x86_64\n" },
	} {
		t.Run(name, func(t *testing.T) {
			f := fedoraHost(t)
			change(f)
			got := f.tools().updateDocker(t.Context())
			if got.Status != toolFailed || got.Problem != problemPackageManager || got.To != f.after {
				t.Fatalf("unverified package installation reported: %+v", got)
			}
		})
	}
}

func TestDNFInstalledPlanVerificationHasIndependentDeadline(t *testing.T) {
	f := fedoraHost(t)
	h := f.tools()
	ctx, cancel := context.WithCancel(t.Context())
	h.confirmDNF = func(ctx context.Context, args []string, check func(string) error) error {
		err := f.confirm(ctx, args, check)
		if len(f.confirmCalls) == 2 {
			cancel()
		}
		return err
	}
	checked := false
	h.run = func(ctx context.Context, name string, args ...string) (string, error) {
		if name == "rpm" && len(f.confirmCalls) == 2 {
			checked = true
			if _, ok := ctx.Deadline(); !ok || ctx.Err() != nil {
				t.Error("post-install verification needs an independent bounded context")
			}
		}
		return f.run(ctx, name, args...)
	}
	if got := h.updateDocker(ctx); got.Status != toolUpdated || !checked {
		t.Fatalf("%+v checked=%v", got, checked)
	}
}

func TestDNFInstalledPlanIgnoresUnrelatedLegacyRPMMetadata(t *testing.T) {
	f := fedoraHost(t)
	f.rpmAfter += "gpg-pubkey 0:12345678-abcdef12 (none)\n"
	if got := f.tools().updateDocker(t.Context()); got.Status != toolUpdated {
		t.Fatalf("%+v", got)
	}
}

func TestDNFInstalledDockerCEPlanRetainsEpoch(t *testing.T) {
	f := fedoraHost(t)
	f.listed = "docker-ce 29.10.0-1.fc45\ndocker-ce-cli 29.10.0-1.fc45\n"
	f.docker, f.after = "29.10.0", "29.10.2"
	f.plan = dnfFixture(t, "dnf5-fedora45-docker-ce-upgrade")
	f.rpmAfter = "docker-ce 3:29.10.2-1.fc45 x86_64\ndocker-ce-cli 1:29.10.2-1.fc45 x86_64\n"
	if got := f.tools().updateDocker(t.Context()); got.Status != toolUpdated {
		t.Fatalf("%+v", got)
	}
}
