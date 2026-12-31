package machine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// DefaultRoot holds everything SAM puts on the machine.
const DefaultRoot = "/opt/sam"

// Layout is where things live under the root. State is private to the supervisor. The programs are
// shared read-only with every slot.
type Layout struct{ Root string }

func (l Layout) Binary() string           { return filepath.Join(l.Root, "bin", "vm-agent") }
func (l Layout) Cloudflared() string      { return filepath.Join(l.Root, "bin", "cloudflared") }
func (l Layout) Node() string             { return filepath.Join(l.Root, "node", nodeVersion) }
func (l Layout) Agents() string           { return filepath.Join(l.Root, "agents") }
func (l Layout) Slots() string            { return filepath.Join(l.Root, "slots") }
func (l Layout) State() string            { return filepath.Join(l.Root, "state") }
func (l Layout) Identity() string         { return filepath.Join(l.State(), "machine.json") }
func (l Layout) Removed() string          { return filepath.Join(l.State(), "removed") }
func (l Layout) SlotDir(id string) string { return filepath.Join(l.Slots(), id) }
func (l Layout) SlotFile(id string) string {
	return filepath.Join(l.State(), "slots", id+".json")
}

// Run holds the broker's socket. Every slot mounts it, read-only.
func (l Layout) Run() string          { return filepath.Join(l.Root, "run") }
func (l Layout) BrokerSocket() string { return filepath.Join(l.Run(), "broker.sock") }

// chatRun holds another socket of the broker, for chats with user ids of their own. It is open to every
// user, but only root can come near it, and the containers it is mounted in, at Run.
func (l Layout) chatRun() string { return filepath.Join(l.State(), "chat-run") }

// Docker holds the Docker client that slots use for their own containers. Like Node, it has a
// directory for each version, because running slots keep the one they started with.
func (l Layout) Docker() string {
	_, digest, _ := strings.Cut(innerDockerImage, "sha256:")
	return filepath.Join(l.Root, "docker", digest[:12])
}

func (l Layout) SlotEnv(id string) string { return filepath.Join(l.State(), "slots", id+".env") }

// SlotLog is what a slot's agent prints, where no container runtime keeps it.
func (l Layout) SlotLog(id string) string { return filepath.Join(l.State(), "slots", id+".log") }

// deleteSlotDir deletes a slot's directory and proves that it is gone. On a Mac it is a link: see
// accountLauncher. Without the link another chat may have the folder, so the link goes last.
func (l Layout) deleteSlotDir(ctx context.Context, id string) error {
	dir := l.SlotDir(id)
	folder, notLink := os.Readlink(dir)
	if notLink == nil {
		if err := vacate(ctx, folder); err != nil {
			return err
		}
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
		return errors.New("the workspace directory is still there")
	}
	return nil
}

func (l Layout) create() error {
	for dir, mode := range map[string]os.FileMode{
		l.Root: 0o755, filepath.Join(l.Root, "bin"): 0o755, l.Agents(): 0o755, l.Run(): 0o755,
		filepath.Dir(l.Node()): 0o755, filepath.Dir(l.Docker()): 0o755,
		// Closed to this machine's users: a workspace may be root in its own container, and could
		// leave a program there that makes whoever runs it root.
		l.Slots(): 0o700,
		l.State(): 0o700, filepath.Join(l.State(), "slots"): 0o700,
	} {
		if err := os.MkdirAll(dir, mode); err != nil {
			return err
		}
		if err := os.Chmod(dir, mode); err != nil {
			return err
		}
	}
	return nil
}

// Identity is what enrollment returned.
type Identity struct {
	InstallID            string    `json:"installId"`
	NodeID               string    `json:"nodeId"`
	UserID               string    `json:"userId"`
	Name                 string    `json:"name"`
	RuntimeIncarnationID string    `json:"runtimeIncarnationId"`
	CallbackToken        string    `json:"callbackToken"`
	MachineKey           string    `json:"machineKey"`
	ControlPlaneURL      string    `json:"controlPlaneUrl"`
	Tunnel               Tunnel    `json:"tunnel"`
	Cloudflared          Connector `json:"cloudflared"`
}

type Tunnel struct {
	Hostname       string `json:"hostname"`
	Port           int    `json:"port"`
	ConnectorToken string `json:"connectorToken"`
}

type Connector struct {
	Version string `json:"version"`
	URL     string `json:"url"`
	SHA256  string `json:"sha256"`
}

func (l Layout) loadIdentity() (*Identity, error) {
	var id Identity
	if err := readJSON(l.Identity(), &id); err != nil {
		return nil, err
	}
	if id.NodeID == "" || id.ControlPlaneURL == "" || id.MachineKey == "" {
		return nil, errors.New("this machine is not registered")
	}
	return &id, nil
}

func readJSON(path string, into any) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, into)
}

// writePrivate replaces a root-only file in one step, so a crash never leaves half of it.
func writePrivate(path string, content []byte) error { return replaceFile(path, content, 0o600) }

func replaceFile(path string, content []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*") // created 0600
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(content); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := errors.Join(tmp.Chmod(mode), tmp.Sync(), tmp.Close()); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func writeJSONFile(path string, value any) error {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	return writePrivate(path, raw)
}

var workspaceIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// validWorkspaceID guards every place an id becomes a path, unit or container name.
func validWorkspaceID(id string) error {
	if !workspaceIDPattern.MatchString(id) {
		return fmt.Errorf("invalid workspace id")
	}
	return nil
}
