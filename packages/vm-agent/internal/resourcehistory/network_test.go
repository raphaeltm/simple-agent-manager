package resourcehistory

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func interfaceLine(name string, received, sent int) string {
	return fmt.Sprintf("%s: %d 1 0 0 0 0 0 0 %d 1 0 0 0 0 0 0\n", name, received, sent)
}

func TestMachineNetworkOnlyForAnIsolatedSlot(t *testing.T) {
	root := t.TempDir()
	for _, private := range []bool{false, true} {
		c := New(Config{ProcRoot: root, OwnNetwork: private,
			ReadCounters: func(context.Context) (Counters, error) { return Counters{MemoryCurrent: 123}, nil }})
		sample := func(lines string) Sample {
			writeFile(t, filepath.Join(root, "self/net/dev"), lines)
			c.sample(t.Context())
			return c.samples[len(c.samples)-1]
		}
		sample(interfaceLine("eth0", 10, 10))
		measured := sample(interfaceLine("eth0", 15, 20))
		if measured.MemoryBytes != 123 {
			t.Fatal("machine usage was lost")
		}
		assertSlotNetworkSample(t, measured, private)
		for _, line := range []string{
			interfaceLine("eth1", 900, 999), // same number of interfaces, different identity
			interfaceLine("eth1", 999, 999) + interfaceLine("eth2", 30, 40),
			interfaceLine("eth1", 1000, 1000) + interfaceLine("eth2", 1, 41),
			interfaceLine("lo", 9, 0), interfaceLine("docker0", 100, 0),
		} {
			if got := sample(line); got.NetworkReceivedBytes != nil || got.NetworkSentBytes != nil {
				t.Errorf("expected a gap, got %+v", got)
			}
		}
	}
}

func assertSlotNetworkSample(t *testing.T, measured Sample, private bool) {
	t.Helper()
	if !private {
		if measured.NetworkReceivedBytes != nil || measured.NetworkSentBytes != nil {
			t.Error("collected machine-wide counters")
		}
		return
	}
	if measured.NetworkReceivedBytes == nil || *measured.NetworkReceivedBytes != 5 ||
		measured.NetworkSentBytes == nil || *measured.NetworkSentBytes != 10 {
		t.Errorf("shared network should be counted once: %+v", measured)
	}
}

// Use the discovery and sampling path and read back the bytes the API receives.
func TestWorkspaceNetworkUpload(t *testing.T) {
	const id = "0123456789abcdef"
	root := t.TempDir()
	cgroup := filepath.Join(root, "docker", id)
	writeFile(t, filepath.Join(cgroup, "cpu.stat"), "usage_usec 125000\n")
	writeFile(t, filepath.Join(cgroup, "memory.current"), "65\n")
	writeFile(t, filepath.Join(root, "self/ns/net"), "host")
	sandbox := filepath.Join(root, "sandbox")
	writeFile(t, sandbox, "workspace")
	pidNS := filepath.Join(root, "42/ns/net")
	if err := os.MkdirAll(filepath.Dir(pidNS), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(sandbox, pidNS); err != nil {
		t.Fatal(err)
	}
	docker := filepath.Join(root, "docker-cli")
	writeFile(t, docker, "#!/bin/sh\necho \"$mode 42\"\n")
	if err := os.Chmod(docker, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SAM_DOCKER_CLI_PATH", docker)
	t.Setenv("sandbox", sandbox)
	t.Setenv("mode", "bridge")
	now := time.Now()
	cfg := Config{CgroupRoot: root, ProcRoot: root, SpoolDir: t.TempDir(), Now: func() time.Time { return now },
		ContainerID: func(context.Context) (string, error) { return id, nil }}
	c := New(cfg)
	dev := filepath.Join(root, "42/net/dev")
	tick := func(rx, tx int) {
		now = now.Add(time.Second)
		writeFile(t, dev, interfaceLine("eth0", rx, tx)+interfaceLine("eth1", 2*rx, tx)+
			interfaceLine("lo", rx, tx)+interfaceLine("docker0", rx, tx)+interfaceLine("veth123", rx, tx))
		c.sample(t.Context())
	}
	tick(10, 9)
	tick(17, 15)
	tick(17, 15)
	tick(20, 1) // Only TX reset. Both fields must disappear.
	tick(21, 4)
	writeFile(t, dev, "eth0: malformed\n")
	c.sample(t.Context())
	tick(26, 7)
	tick(29, 9)
	if err := os.Remove(pidNS); err != nil {
		t.Fatal(err)
	}
	writeFile(t, pidNS, "reused PID")
	tick(1000, 1000)

	body, _ := c.buildUploads(true)
	if body == nil {
		t.Fatal("no upload")
	}
	wire, err := base64.StdEncoding.DecodeString(body.CompressedBase64)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := gzip.NewReader(bytes.NewReader(wire))
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var chunk struct{ Samples []map[string]any }
	if err := json.NewDecoder(reader).Decode(&chunk); err != nil || len(chunk.Samples) != 9 {
		t.Fatalf("upload: %v, %v", err, chunk)
	}
	known := map[int][2]float64{1: {21, 12}, 2: {0, 0}, 4: {3, 6}, 7: {9, 4}}
	for i, s := range chunk.Samples {
		want, measured := known[i]
		received, hasRX := s["networkReceivedBytes"]
		sent, hasTX := s["networkSentBytes"]
		if s["memoryBytes"] != float64(65) || hasRX != measured || hasTX != measured ||
			measured && (received != want[0] || sent != want[1]) {
			t.Errorf("sample %d: %+v", i, s)
		}
	}

	for _, mode := range []string{"host", "container:neighbor", "none", "bridge"} {
		t.Setenv("mode", mode)
		t.Setenv("sandbox", pidNS)
		if mode == "bridge" {
			// Even a reported private network must pass the namespace check.
			hostNS := filepath.Join(root, "self/ns/net")
			if err := os.Remove(hostNS); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(pidNS, hostNS); err != nil {
				t.Fatal(err)
			}
		}
		c = New(cfg)
		tick(14, 14)
		tick(16, 16)
		if got, _ := json.Marshal(c.samples[1]); bytes.Contains(got, []byte("networkReceivedBytes")) {
			t.Errorf("%s attributed to workspace: %s", mode, got)
		}
	}
}

func TestMissingDockerInspectionDoesNotDisableNetworkPermanently(t *testing.T) {
	root := t.TempDir()
	const id = "0123456789abcdef"
	writeFile(t, filepath.Join(root, "docker", id, "cpu.stat"), "usage_usec 125000\n")
	writeFile(t, filepath.Join(root, "docker", id, "memory.current"), "65\n")
	writeFile(t, filepath.Join(root, "self/ns/net"), "host")
	sandbox := filepath.Join(root, "42/ns/net")
	writeFile(t, sandbox, "slot")
	dev := filepath.Join(root, "42/net/dev")
	writeFile(t, dev, interfaceLine("eth0", 10, 15))
	docker := filepath.Join(root, "docker-cli")
	t.Setenv("SAM_DOCKER_CLI_PATH", docker)
	t.Setenv("sandbox", sandbox)
	c := New(Config{CgroupRoot: root, ProcRoot: root, SpoolDir: t.TempDir(),
		ContainerID: func(context.Context) (string, error) { return id, nil }})
	c.sample(t.Context())
	writeFile(t, docker, "#!/bin/sh\necho \"bridge 42\"\n")
	if err := os.Chmod(docker, 0o700); err != nil {
		t.Fatal(err)
	}
	c.sample(t.Context())
	if c.samples[1].MemoryBytes != 65 || c.lastCounters.network != nil {
		t.Fatal("cgroup counters interrupted or inspection retried before next chunk")
	}
	c.buildUploads(false)
	c.sample(t.Context())
	writeFile(t, dev, interfaceLine("eth0", 14, 18))
	c.sample(t.Context())
	if sent := c.samples[1].NetworkSentBytes; sent == nil || *sent != 3 {
		t.Fatalf("no network after Docker recovered: %+v", c.samples)
	}
}

// On a node whose workspaces run on the Docker user's daemon, the SandboxKey Docker reports lives
// in RootlessKit's mount namespace and is absent on the VM. The workspace's traffic must still be
// measured, through its first process's namespace.
func TestWorkspaceNetworkIsMeasuredWithoutTheSandboxPath(t *testing.T) {
	const id = "0123456789abcdef"
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "docker", id, "cpu.stat"), "usage_usec 125000\n")
	writeFile(t, filepath.Join(root, "docker", id, "memory.current"), "65\n")
	writeFile(t, filepath.Join(root, "self/ns/net"), "host")
	writeFile(t, filepath.Join(root, "42/ns/net"), "workspace")
	docker := filepath.Join(root, "docker-cli")
	// The daemon answers the way RootlessKit's does: a sandbox path that does not exist here.
	writeFile(t, docker, "#!/bin/sh\ncase \"$*\" in *SandboxKey*) echo \"bridge 42 /run/user/1001/docker/netns/abc\" ;; *) echo \"bridge 42\" ;; esac\n")
	if err := os.Chmod(docker, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SAM_DOCKER_CLI_PATH", docker)
	now := time.Now()
	c := New(Config{CgroupRoot: root, ProcRoot: root, SpoolDir: t.TempDir(), Now: func() time.Time { return now },
		ContainerID: func(context.Context) (string, error) { return id, nil }})
	dev := filepath.Join(root, "42/net/dev")
	writeFile(t, dev, interfaceLine("eth0", 10, 15))
	c.sample(t.Context())
	now = now.Add(time.Second)
	writeFile(t, dev, interfaceLine("eth0", 14, 18))
	c.sample(t.Context())
	if len(c.samples) != 2 || c.samples[1].NetworkReceivedBytes == nil || *c.samples[1].NetworkReceivedBytes != 4 ||
		c.samples[1].NetworkSentBytes == nil || *c.samples[1].NetworkSentBytes != 3 {
		t.Fatalf("workspace traffic not measured: %+v", c.samples)
	}
}
