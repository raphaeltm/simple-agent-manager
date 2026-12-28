//go:build integration

package machine

import (
	"context"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"
)

// TestToolUpdateOfThisMachine updates the Docker of the machine it runs on, the way the service does:
// SAM's program, started as a unit of its own. It needs root, systemd, and a Docker that is older than
// its package source offers. scripts/ci/test-machine-tool-update.sh prepares that:
//
//	sudo env PATH="$PATH" SAM_TEST_UPDATES_DOCKER=1 go test -tags integration ./internal/machine -run ToolUpdateOfThisMachine -v
func TestToolUpdateOfThisMachine(t *testing.T) {
	if os.Getenv("SAM_TEST_UPDATES_DOCKER") != "1" {
		t.Skip("it changes the Docker of this machine")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	// The program knows no other place than this one.
	layout := Layout{Root: DefaultRoot}
	if exists(layout.Root) {
		t.Fatalf("%s exists: this machine belongs to a SAM", layout.Root)
	}
	t.Cleanup(func() { _ = os.RemoveAll(layout.Root) })
	if err := layout.create(); err != nil {
		t.Fatal(err)
	}
	build := exec.Command("go", "build", "-buildvcs=false", "-o", layout.Binary(), "../..")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	host := newHostTools()
	docker := func() toolReport {
		t.Helper()
		tools, err := host.report(ctx)
		if err != nil || len(tools) != 1 {
			t.Fatalf("tools = %+v, %v", tools, err)
		}
		return tools[0]
	}
	update := func(tool string) (result toolResult) {
		t.Helper()
		_ = os.Remove(layout.updateResult())
		if err := startToolUpdate(ctx, layout, tool); err != nil {
			t.Fatal(err)
		}
		for toolUpdateRuns(ctx) {
			pause(ctx, time.Second)
		}
		if err := readJSON(layout.updateResult(), &result); err != nil {
			journal, _ := output(ctx, "journalctl", "--no-pager", "--unit", toolUpdateUnit)
			t.Fatalf("no result: %v\n%s", err, journal)
		}
		return result
	}

	before := docker()
	if !before.CanUpdate || before.Source != "docker" || before.Latest == "" || before.Latest == before.Version {
		t.Fatalf("Docker before = %+v", before)
	}
	// A container that restarts by itself stands for everything else that runs here.
	if err := command(ctx, "docker", "run", "--detach", "--name", "sam-keeps", "--restart", "always", "alpine", "sleep", "3600"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = command(context.Background(), "docker", "rm", "--force", "sam-keeps") })
	others := func() string {
		t.Helper()
		listed, err := output(ctx, "dpkg-query", "-W", "-f", `${Package} ${Version}\n`)
		if err != nil {
			t.Fatal(err)
		}
		return strings.Join(slices.DeleteFunc(strings.Split(listed, "\n"), func(line string) bool {
			name, _, _ := strings.Cut(line, " ")
			return slices.Contains(dockerPackages, name)
		}), "\n")
	}
	untouched := others()

	// A package that its owner holds back stays, and so does everything else.
	if err := command(ctx, "apt-mark", "hold", "docker-ce"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = command(context.Background(), "apt-mark", "unhold", "docker-ce") })
	if got := update("docker"); got.Status != toolFailed || got.Problem != problemHeld || len(got.Packages) != 1 {
		t.Fatalf("with a held package = %+v", got)
	}
	if now := docker(); now.Version != before.Version {
		t.Fatalf("a held Docker went from %s to %s", before.Version, now.Version)
	}
	if err := command(ctx, "apt-mark", "unhold", "docker-ce"); err != nil {
		t.Fatal(err)
	}

	if got := update("docker"); got.Status != toolUpdated || got.From != before.Version || got.To != before.Latest {
		t.Fatalf("update = %+v, want %s to %s", got, before.Version, before.Latest)
	}
	if now := docker(); now.Version != before.Latest || now.Latest != "" {
		t.Fatalf("Docker after = %+v", now)
	}
	up := ""
	for wait := time.Now().Add(time.Minute); up == "" && time.Now().Before(wait); pause(ctx, time.Second) {
		up, _ = output(ctx, "docker", "ps", "--quiet", "--filter", "name=sam-keeps", "--filter", "status=running")
	}
	if up == "" {
		t.Error("the owner's container did not come back")
	}
	if now := others(); now != untouched {
		t.Errorf("other packages changed:\n%s\n---\n%s", untouched, now)
	}
	if got := update("docker"); got.Status != toolCurrent || got.To != before.Latest {
		t.Errorf("second update = %+v", got)
	}

	// The program itself refuses what is not on its list, whoever starts it.
	_ = os.Remove(layout.updateResult())
	for _, name := range []string{"curl", "docker;id", "../docker", ""} {
		if err := command(ctx, layout.Binary(), "machine", updateToolCommand, name); err == nil {
			t.Errorf("%q was accepted", name)
		}
	}
	if exists(layout.updateResult()) {
		t.Error("a refused name left a result")
	}
}
