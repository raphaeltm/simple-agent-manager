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
	"os/exec"
	"os/signal"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

// Main runs `vm-agent machine <command>` and returns the exit code.
func Main(args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: vm-agent machine install|uninstall|lock|unlock|docker|chat-docker|accounts|run|warm|version")
		return 2
	}
	flags := flag.NewFlagSet("machine "+args[0], flag.ContinueOnError)
	controlPlaneURL := flags.String("url", "", "the SAM API address")
	if err := flags.Parse(args[1:]); err != nil {
		return 2
	}
	// Workspaces run as another user and must be able to read what this writes. What they must not
	// read has its own mode.
	syscall.Umask(0o022)
	layout := Layout{Root: DefaultRoot}
	ctx := context.Background()
	var err error
	switch args[0] {
	case "install":
		err = install(ctx, layout, *controlPlaneURL, os.Getenv("SAM_JOIN_CODE"))
	case "run":
		if err = run(layout); errors.Is(err, errUpdated) {
			return 0
		}
	case "warm": // only as launcher.Warm starts it
		err = warm(ctx, *controlPlaneURL)
	case updateToolCommand: // only as startToolUpdate starts it
		// A shutdown of the machine stops what may be stopped halfway. An installation may not.
		ending, stop := signal.NotifyContext(ctx, syscall.SIGTERM)
		defer stop()
		syscall.CloseOnExec(updateHeldFile)
		err = updateTool(ending, layout, newHostTools(), flags.Arg(0))
	case "version":
		fmt.Println(sysinfo.Version)
	case chatDockerCheckCommand:
		fmt.Println(chatDockerVersion)
	case lockCheckCommand:
		fmt.Println(lockVersion)
	case lockCommand:
		err = lockHere(ctx, layout)
	case unlockCommand:
		err = unlockHere(ctx, layout)
	case "docker":
		err = dockerCommand(ctx, layout, flags.Args())
	case chatDockerCommand:
		err = chatDockerSwitch(ctx, layout, runtime.GOOS, flags.Args())
	case "accounts":
		err = printAccounts(os.Stdout, layout)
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

// install registers this machine and starts its service. What can be checked on this machine is
// checked before the single-use code is spent, and the code is spent before anything large is
// downloaded, so that it is worthless within seconds. A repeated install goes on from there.
func install(ctx context.Context, layout Layout, controlPlaneURL, code string) error {
	parsed, err := url.Parse(controlPlaneURL)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "https" && parsed.Hostname() != "127.0.0.1") {
		return errors.New("--url must be the https address of your SAM API")
	}
	if os.Geteuid() != 0 {
		return errors.New("run this with sudo: it adds a background service")
	}
	id, notRegistered := layout.loadIdentity()
	if notRegistered == nil && hostService().Runs(ctx) {
		return fmt.Errorf("this machine is already registered as %q; run `%s machine uninstall` first", id.Name, layout.Binary())
	}
	l, err := newLauncher(ctx, layout)
	if err != nil {
		return err
	}
	if _, err := nobody(); err != nil {
		return err
	}
	if err := layout.create(); err != nil {
		return err
	}
	if err := installSelf(layout.Binary()); err != nil {
		return err
	}
	step := timer()
	if notRegistered != nil {
		if id, err = enroll(ctx, layout, controlPlaneURL, code); err != nil {
			return err
		}
	}
	step("registered as " + id.Name)
	if err := finishInstall(ctx, layout, l, id, step); err != nil {
		return fmt.Errorf("%w\nThis machine is registered but not in use yet. Run the same command again to go on, or `%s machine uninstall` to give up", err, layout.Binary())
	}
	if runtime.GOOS == "darwin" {
		for _, home := range openHomes("/Users") {
			quoted := "'" + strings.ReplaceAll(home, "'", `'\''`) + "'"
			fmt.Printf("sam: every user of this Mac can look into %s, and so can your chats. To close it, run: sudo chmod o-rwx %s\n", home, quoted)
		}
	}
	fmt.Printf("sam: %s is in your pool. It shows as online in SAM within a few seconds.\n", id.Name)
	return nil
}

func enroll(ctx context.Context, layout Layout, controlPlaneURL, code string) (*Identity, error) {
	if code == "" {
		return nil, errors.New("a join code is needed")
	}
	machineFacts, err := collectFacts()
	if err != nil {
		return nil, err
	}
	installID, err := installationID(layout)
	if err != nil {
		return nil, err
	}
	id := &Identity{ControlPlaneURL: controlPlaneURL}
	cp := newControlPlane(layout, id)
	// The same install id makes a repeated call after a lost answer return the same machine.
	err = retry(ctx, 3, func() error {
		return cp.post(ctx, "/api/machines/enroll", "", map[string]any{"code": code, "installId": installID, "facts": machineFacts}, id)
	})
	if err != nil {
		return nil, fmt.Errorf("SAM did not accept this machine: %w", err)
	}
	if id.Cloudflared.SHA256 == "" {
		return nil, errors.New("SAM sent no checksum for cloudflared")
	}
	id.InstallID = installID
	return id, writeJSONFile(layout.Identity(), id)
}

func finishInstall(ctx context.Context, layout Layout, l launcher, id *Identity, step func(string)) error {
	if err := layout.installConnector(ctx, id.Cloudflared); err != nil {
		return fmt.Errorf("fetch the tunnel connector: %w", err)
	}
	step("tunnel connector ready")
	if err := l.Tools(ctx); err != nil {
		return fmt.Errorf("fetch what workspaces need: %w", err)
	}
	step("tools for workspaces ready")
	service := hostService()
	if err := os.WriteFile(service.Path(), []byte(service.Definition(layout)), 0o644); err != nil {
		return err
	}
	if err := service.Start(ctx); err != nil {
		return err
	}
	step("service started")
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
	if err := checkExecutablePath(to, true); err != nil {
		return err
	}
	out, err := os.CreateTemp(filepath.Dir(to), ".vm-agent-*")
	if err != nil {
		return err
	}
	tmp := out.Name()
	defer os.Remove(tmp)
	_, copyErr := io.Copy(out, in)
	if err := errors.Join(copyErr, out.Chmod(0o755), out.Close()); err != nil {
		return err
	}
	if err := hardenBinary(context.Background(), tmp); err != nil {
		return errors.Join(err, os.Remove(tmp))
	}
	if err := nativeExecutableLabel(context.Background(), tmp, to); err != nil {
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
func nobody() (*syscall.SysProcAttr, error) {
	account, err := user.Lookup("nobody")
	if err != nil {
		return nil, err
	}
	uid, uidErr := strconv.ParseUint(account.Uid, 10, 32)
	gid, gidErr := strconv.ParseUint(account.Gid, 10, 32)
	if err := errors.Join(uidErr, gidErr); err != nil {
		return nil, err
	}
	return &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}}, nil
}

// uninstall stops everything SAM runs here and deletes what it put on the machine. It also cleans up
// after an install that did not finish.
func uninstall(ctx context.Context, layout Layout) error {
	if os.Geteuid() != 0 {
		return errors.New("run this with sudo: it removes a background service")
	}
	service := hostService()
	if exists(service.Path()) {
		if err := service.Stop(ctx); err != nil {
			return err
		}
	}
	removeWorkspaces := func(context.Context) error { return nil } // without Docker there are no containers
	if runtime.GOOS == "darwin" {
		removeWorkspaces = accountLauncher{layout: layout}.RemoveAll
	} else if _, err := exec.LookPath("docker"); err == nil {
		removeWorkspaces = containerLauncher{layout: layout}.RemoveAll
	}
	if runtime.GOOS == "linux" {
		removeContainers := removeWorkspaces
		removeWorkspaces = func(ctx context.Context) error {
			// The chats' agents first: they may still be using their Docker.
			return errors.Join(removeContainers(ctx), removeChatDockers(ctx))
		}
	}
	if err := deleteAll(ctx, removeWorkspaces, service.Path(), layout.Root, acp.SharedCodexRuntimeRoot); err != nil {
		return err
	}
	fmt.Println("sam: removed from this machine. Remove it in SAM as well if it is still listed.")
	return nil
}

// deleteAll deletes the files only once no workspace is left: with a Docker that does not answer,
// some could stay behind with nothing here that knows of them.
func deleteAll(ctx context.Context, removeWorkspaces func(context.Context) error, paths ...string) error {
	if err := removeWorkspaces(ctx); err != nil {
		return fmt.Errorf("the workspaces could not be removed, so nothing was deleted: %w", err)
	}
	for _, path := range paths {
		if err := os.RemoveAll(path); err != nil {
			return err
		}
	}
	return nil
}
