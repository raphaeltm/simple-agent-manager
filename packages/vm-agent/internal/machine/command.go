package machine

import (
	"context"
	"crypto/rand"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
)

// Main runs `vm-agent machine <command>` and returns the exit code.
func Main(args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: vm-agent machine install|run|warm|uninstall")
		return 2
	}
	flags := flag.NewFlagSet("machine "+args[0], flag.ContinueOnError)
	root := flags.String("root", DefaultRoot, "where SAM keeps its files")
	controlPlaneURL := flags.String("url", "", "the SAM API address")
	if err := flags.Parse(args[1:]); err != nil {
		return 2
	}
	layout := Layout{Root: *root}
	ctx := context.Background()
	var err error
	switch args[0] {
	case "install":
		err = install(ctx, layout, *controlPlaneURL, os.Getenv("SAM_JOIN_CODE"))
	case "run":
		if err = run(layout); errors.Is(err, errUpdated) {
			return 0
		}
	case "warm":
		err = layout.warm(ctx)
	case "uninstall":
		err = uninstall(ctx, layout)
	default:
		err = fmt.Errorf("unknown command %q", args[0])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "sam:", err)
		return 1
	}
	return 0
}

// install registers this machine and starts its service. Everything that can fail on this machine
// is checked before the single-use code is spent.
func install(ctx context.Context, layout Layout, controlPlaneURL, code string) error {
	parsed, err := url.Parse(controlPlaneURL)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "https" && parsed.Hostname() != "127.0.0.1") {
		return errors.New("--url must be the https address of your SAM API")
	}
	if code == "" {
		return errors.New("a join code is needed")
	}
	if os.Geteuid() != 0 {
		return errors.New("run this with sudo: it adds a background service")
	}
	if runtime.GOOS != "linux" {
		return fmt.Errorf("this version of SAM cannot use a %s machine", runtime.GOOS)
	}
	if existing, err := layout.loadIdentity(); err == nil {
		return fmt.Errorf("this machine is already registered as %q; run `%s machine uninstall` first", existing.Name, layout.Binary())
	}
	if _, err := newContainerLauncher(ctx, layout); err != nil {
		return err
	}
	if err := layout.create(); err != nil {
		return err
	}
	if err := installSelf(layout.Binary()); err != nil {
		return err
	}
	step := timer()
	if err := layout.installNode(ctx); err != nil {
		return fmt.Errorf("install Node.js: %w", err)
	}
	step("Node.js ready")
	if err := layout.prepareDocker(ctx); err != nil {
		return fmt.Errorf("fetch the workspace images: %w", err)
	}
	step("workspace images ready")
	machineFacts, err := collectFacts()
	if err != nil {
		return err
	}
	installID, err := installationID(layout)
	if err != nil {
		return err
	}
	id := &Identity{ControlPlaneURL: controlPlaneURL}
	cp := newControlPlane(layout, id)
	// The same install id makes a repeated call after a lost answer return the same machine.
	err = retry(ctx, 3, func() error {
		return cp.post(ctx, "/api/machines/enroll", "", map[string]any{"code": code, "installId": installID, "facts": machineFacts}, id)
	})
	if err != nil {
		return fmt.Errorf("SAM did not accept this machine: %w", err)
	}
	id.InstallID = installID
	if err := writeJSONFile(layout.Identity(), id); err != nil {
		return err
	}
	step("registered as " + id.Name)

	if id.Cloudflared.SHA256 == "" {
		return errors.New("SAM sent no checksum for cloudflared")
	}
	if err := download(ctx, id.Cloudflared.URL, id.Cloudflared.SHA256, layout.Cloudflared(), 0o755); err != nil {
		return err
	}
	step("tunnel connector ready")
	if err := os.WriteFile(servicePath, []byte(serviceDefinition(layout)), 0o644); err != nil {
		return err
	}
	if err := startService(ctx); err != nil {
		return err
	}
	step("service started")
	fmt.Printf("sam: %s is in your pool. It shows as online in SAM within a few seconds.\n", id.Name)
	return nil
}

func timer() func(string) {
	started := time.Now()
	return func(what string) { fmt.Printf("sam: %s (%.1fs)\n", what, time.Since(started).Seconds()) }
}

func installSelf(to string) error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	in, err := os.Open(self)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := to + ".new"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	if err := errors.Join(copyErr, out.Chmod(0o755), out.Close()); err != nil {
		return err
	}
	return os.Rename(tmp, to)
}

// installationID is this machine's own random id. It is kept from the first attempt on.
func installationID(layout Layout) (string, error) {
	path := filepath.Join(layout.State(), "install-id")
	if raw, err := os.ReadFile(path); err == nil && len(raw) == 36 {
		return string(raw), nil
	}
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	id := fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
	return id, writePrivate(path, []byte(id))
}

// nobody runs the connector without privileges: it needs only the network and its token.
func nobody() *syscall.SysProcAttr {
	account, err := user.Lookup("nobody")
	if err != nil || os.Geteuid() != 0 {
		return nil
	}
	uid, uidErr := strconv.ParseInt(account.Uid, 10, 64)
	gid, gidErr := strconv.ParseInt(account.Gid, 10, 64)
	if uidErr != nil || gidErr != nil {
		return nil
	}
	return &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}}
}

// uninstall stops everything SAM runs here and deletes what it put on the machine. It also cleans up
// after an install that did not finish.
func uninstall(ctx context.Context, layout Layout) error {
	if os.Geteuid() != 0 {
		return errors.New("run this with sudo: it removes a background service")
	}
	if _, err := os.Stat(servicePath); err == nil {
		if err := stopService(ctx); err != nil {
			return err
		}
	}
	l, err := newContainerLauncher(ctx, layout)
	if err != nil {
		return err
	}
	if err := l.RemoveAll(ctx); err != nil {
		return err
	}
	for _, path := range []string{servicePath, layout.Root, acp.SharedCodexRuntimeRoot} {
		if err := os.RemoveAll(path); err != nil {
			return err
		}
	}
	fmt.Println("sam: removed from this machine. Remove it in SAM as well if it is still listed.")
	return nil
}
