package machine

// Docker for the chats of a Mac, if the Mac's owner switches it on: with `machine docker on`, or on the
// machine's page (mac_docker_switch.go).
//
// Containers need Linux, so there is one virtual Linux machine for the whole Mac. Colima runs it as a
// hidden user of its own, without administrator rights and with nobody signed in. All chats share it:
// one for each chat would take about 2 GB of memory each. The virtual machine gets the chats' project
// folders and nothing else of the Mac. The chats' homes are closed to Docker's user (openToDocker). But
// whoever may use Docker may put any project into a container and change it there, and with it what the
// other chat runs next. So with Docker on, chats are no longer kept apart from each other.

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"
)

const (
	// dockerNumber is the number of Docker's user, after those of the chats and the installer.
	dockerNumber      = installerNumber + 1
	dockerServiceName = "org.simple-agent-manager.docker"

	// The first start downloads the system of the virtual machine, about 350 MB.
	dockerStartTimeout  = 20 * time.Minute
	dockerStopTimeout   = time.Minute
	dockerPollInterval  = time.Second
	dockerAnswerTimeout = 30 * time.Second

	minDockerCPUs, minDockerMemoryGB, defaultDockerDiskGB = 2, 2, 60
	// maxDefaultDockerMemoryGB is what an owner gets without asking for more.
	maxDefaultDockerMemoryGB = 8
)

// dockerDownload is a program that Docker on a Mac needs. An archive is unpacked into the folder To, and
// a program becomes the file To.
type dockerDownload struct{ URL, SHA256, To string }

// dockerDownloads are pinned. Colima, Lima, Compose and Buildx publish these checksums. Docker publishes
// none for its client; this is that of the file its server had on 2026-12-28.
var dockerDownloads = []dockerDownload{
	{"https://github.com/abiosoft/colima/releases/download/v0.10.3/colima-Darwin-arm64",
		"980ad8bf61a4ca370243f4cb41401a61276dcd2c2502bee7b9b86f9250169f34", "bin/colima"},
	{"https://github.com/lima-vm/lima/releases/download/v2.3.2/lima-2.3.2-Darwin-arm64.tar.gz",
		"40fcf4757d218735382c25ac69b82eb6cff87e85f55eb476352372080d92cf51", "."},
	{"https://download.docker.com/mac/static/stable/aarch64/docker-29.10.2.tgz",
		"d014808f55a299eb8f61c8c13c47fc673bf8092a92ff87c48b33dc975fe895f6", "client"},
	{"https://github.com/docker/compose/releases/download/v5.8.1/docker-compose-darwin-aarch64",
		"775ddf9cfad37b21a29dd83707481d3806c2a83ed2139bc5f19543857d341d81", "plugins/docker-compose"},
	{"https://github.com/docker/buildx/releases/download/v0.39.1/buildx-v0.39.1.darwin-arm64",
		"7a7f10602f0826d36b046e8db012b4cbfaa4ba56f9d2a5d374fe5bb7ae864fc4", "plugins/docker-buildx"},
}

// macDocker is where Docker of a Mac lives and how it runs.
type macDocker struct{ layout Layout }

// dockerSettings is what the owner chose. The file with them says that Docker is on.
type dockerSettings struct {
	CPUs     int `json:"cpus"`
	MemoryGB int `json:"memoryGb"`
	DiskGB   int `json:"diskGb"`
}

func (d macDocker) root() string         { return filepath.Join(d.layout.Root, "shared-docker") }
func (d macDocker) home() string         { return filepath.Join(d.root(), "home") }
func (d macDocker) run() string          { return filepath.Join(d.root(), "run") }
func (d macDocker) socket() string       { return filepath.Join(d.run(), "default", "docker.sock") }
func (d macDocker) settingsFile() string { return filepath.Join(d.layout.State(), "docker.json") }
func (d macDocker) log() string          { return filepath.Join(d.root(), "docker.log") }
func (d macDocker) service() string      { return filepath.Join(d.root(), "service.plist") }
func (d macDocker) on() bool             { return exists(d.settingsFile()) }

// removing is there from the start of a removal to its end. If it stays, a part of Docker is left.
func (d macDocker) removing() string { return filepath.Join(d.layout.State(), "docker.removing") }

// tools has a folder for each set of versions, because Docker and running chats keep the one they
// started with.
func (d macDocker) tools() string {
	digest := sha256.New()
	for _, file := range dockerDownloads {
		digest.Write([]byte(file.SHA256 + file.To))
	}
	return filepath.Join(d.root(), "tools", hex.EncodeToString(digest.Sum(nil))[:12])
}

// current is a link to the tools of this version, as soon as they are complete.
func (d macDocker) current() string { return filepath.Join(d.root(), "current") }
func (d macDocker) client() string  { return filepath.Join(d.current(), "client") }

// locked keeps the owner's command and SAM's service from changing Docker at the same time.
func (d macDocker) locked(work func() error) error {
	lock, err := os.OpenFile(filepath.Join(d.layout.State(), "docker.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	return work()
}

// dockerCommand is `machine docker on|off`, which the owner runs with sudo.
func dockerCommand(ctx context.Context, layout Layout, args []string) error {
	d := macDocker{layout}
	flags := flag.NewFlagSet("machine docker on", flag.ContinueOnError)
	chosen := dockerSettings{}
	flags.IntVar(&chosen.CPUs, "cpus", 0, "processors for Docker (default: half of the Mac's)")
	flags.IntVar(&chosen.MemoryGB, "memory", 0, "memory for Docker in GB (default: a quarter of the Mac's)")
	flags.IntVar(&chosen.DiskGB, "disk", 0, fmt.Sprintf("the most disk Docker may take, in GB (default: %d)", defaultDockerDiskGB))
	if len(args) == 0 || (args[0] != "on" && args[0] != "off") {
		return errors.New("usage: vm-agent machine docker on [--cpus N] [--memory GB] [--disk GB] | vm-agent machine docker off")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", flags.Arg(0))
	}
	if runtime.GOOS != "darwin" {
		return errors.New("this is only for a Mac: on Linux, chats have Docker already")
	}
	if os.Geteuid() != 0 {
		return errors.New("run this with sudo: it adds or removes a background service")
	}
	ctx, stop := signal.NotifyContext(ctx, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	if args[0] == "off" {
		if err := d.remove(ctx); err != nil {
			return err
		}
		fmt.Println("sam: Docker is off, and its containers, images and volumes are deleted.")
		return nil
	}
	if _, err := layout.loadIdentity(); err != nil {
		return fmt.Errorf("this machine is not registered with SAM: %w", err)
	}
	return d.locked(func() error {
		if d.on() {
			var before dockerSettings
			if err := readJSON(d.settingsFile(), &before); err != nil {
				return err
			}
			chosen = chosen.or(before)
		}
		return d.choose(ctx, chosen)
	})
}

// choose switches Docker on with what the owner chose, and the usual sizes for the rest.
func (d macDocker) choose(ctx context.Context, chosen dockerSettings) error {
	if exists(d.removing()) { // the owner wanted all of it gone, so it does not come back with old data
		if err := d.clear(ctx); err != nil {
			return err
		}
	}
	info, err := collectFacts()
	if err != nil {
		return err
	}
	settings, err := chosen.complete(info.VCPU, info.MemoryMB/1024)
	if err != nil {
		return err
	}
	return d.switchOn(ctx, settings)
}

// or keeps what the owner chose earlier and did not name now.
func (s dockerSettings) or(before dockerSettings) dockerSettings {
	return dockerSettings{CPUs: cmp.Or(s.CPUs, before.CPUs), MemoryGB: cmp.Or(s.MemoryGB, before.MemoryGB), DiskGB: cmp.Or(s.DiskGB, before.DiskGB)}
}

// complete fills in what the owner never chose.
func (s dockerSettings) complete(cpus, memoryGB int) (dockerSettings, error) {
	if s.CPUs == 0 {
		s.CPUs = max(minDockerCPUs, cpus/2)
	}
	if s.MemoryGB == 0 {
		s.MemoryGB = min(max(minDockerMemoryGB, memoryGB/4), maxDefaultDockerMemoryGB)
	}
	if s.DiskGB == 0 {
		s.DiskGB = defaultDockerDiskGB
	}
	switch {
	case s.CPUs < 1 || s.CPUs > cpus:
		return s, fmt.Errorf("--cpus must be between 1 and %d", cpus)
	case s.MemoryGB < minDockerMemoryGB || s.MemoryGB >= memoryGB:
		return s, fmt.Errorf("--memory must be at least %d and less than this Mac's %d", minDockerMemoryGB, memoryGB)
	case s.DiskGB < 10:
		return s, errors.New("--disk must be at least 10")
	}
	return s, nil
}

// switchOn starts Docker, or starts it again with other settings. Chats see it only once it answers. If
// it does not, the Mac is as before: without Docker, or with the earlier settings.
func (d macDocker) switchOn(ctx context.Context, settings dockerSettings) error {
	if foreign(dockerNumber) {
		return errors.New("another account of this Mac has the user id that SAM runs Docker with")
	}
	var before dockerSettings
	if d.on() {
		if err := readJSON(d.settingsFile(), &before); err != nil {
			return err
		}
	}
	fmt.Println("sam: with Docker, your chats on this Mac are less separate from each other, because they all share it. A chat can then reach the containers and change the project folders of the others, so it could also get at what they sign in with. If you do not want that, press Ctrl-C now, or turn Docker off again later.")
	step := timer()
	if err := d.install(ctx); err != nil {
		return fmt.Errorf("%w: %w", errDockerDownload, err)
	}
	step("programs for Docker ready")
	// This closes the cloud metadata network to Docker's user too. SAM's service did it when it started,
	// unless an earlier version runs. What else the service put into the packet filter stays.
	if err := errors.Join(loadOwnRules(ctx), command(ctx, "/sbin/pfctl", "-E")); err != nil {
		return err
	}
	if err := (accountLauncher{layout: d.layout}).createAccount(ctx, dockerNumber, noHome); err != nil {
		return err
	}
	fmt.Println("sam: starting Docker. The first time takes a few minutes, because it downloads a small Linux.")
	err := d.start(ctx, settings)
	if err == nil {
		err = d.await(ctx)
	}
	if err == nil {
		err = writeJSONFile(d.settingsFile(), settings)
	}
	if err != nil {
		said, _ := os.ReadFile(d.log())
		err = fmt.Errorf("docker did not start: %w\n%s", err, printable(tail(strings.TrimSpace(string(said)), 2000)))
		ctx := context.WithoutCancel(ctx) // also after Ctrl-C
		if d.on() {
			fmt.Println("sam: going back to the earlier settings")
			return errors.Join(err, d.start(ctx, before))
		}
		return errors.Join(err, d.stop(ctx), unlessAbsent(os.Remove(d.service())))
	}
	step(fmt.Sprintf("Docker is on, with %d processors and up to %d GB of memory", settings.CPUs, settings.MemoryGB))
	fmt.Println("sam: chats that start from now on can use it. Open chats can use it after they sleep and wake up.")
	d.deleteOldTools(ctx)
	return nil
}

func (d macDocker) start(ctx context.Context, settings dockerSettings) error {
	if err := d.stop(ctx); err != nil {
		return err
	}
	if err := errors.Join(d.prepareFolders(ctx), replaceFile(d.service(), []byte(d.definition(settings)), 0o644)); err != nil {
		return err
	}
	return startDaemon(ctx, dockerServiceName, d.service())
}

// printable is for the owner's terminal, which would obey control characters.
func printable(text string) string {
	return strings.Map(func(r rune) rune {
		if r != '\n' && !unicode.IsPrint(r) {
			return -1
		}
		return r
	}, text)
}

func unlessAbsent(err error) error {
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// install downloads the programs of this version of SAM, if they are not there yet.
func (d macDocker) install(ctx context.Context) error {
	if !exists(d.tools()) {
		if err := d.downloadTools(ctx); err != nil {
			return err
		}
	}
	link := d.current() + ".new"
	return errors.Join(unlessAbsent(os.Remove(link)), os.Symlink(d.tools(), link), os.Rename(link, d.current()))
}

func (d macDocker) downloadTools(ctx context.Context) error {
	if platform() != "darwin-arm64" {
		return errors.New("Docker needs a Mac with Apple silicon")
	}
	fresh := d.tools() + ".new"
	if err := errors.Join(os.RemoveAll(fresh), os.MkdirAll(fresh, 0o755)); err != nil {
		return err
	}
	defer os.RemoveAll(fresh)
	for _, file := range dockerDownloads {
		to := filepath.Join(fresh, file.To)
		if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
			return err
		}
		if !strings.HasSuffix(file.URL, "gz") {
			if err := download(ctx, file.URL, file.SHA256, to, 0o755); err != nil {
				return fmt.Errorf("%s: %w", filepath.Base(to), err)
			}
			continue
		}
		archive := filepath.Join(d.layout.State(), "docker-download.tgz")
		err := download(ctx, file.URL, file.SHA256, archive, 0o600)
		if err == nil {
			err = unpack(archive, to)
		}
		if err := errors.Join(err, unlessAbsent(os.Remove(archive))); err != nil {
			return fmt.Errorf("%s: %w", filepath.Base(file.URL), err)
		}
	}
	return os.Rename(fresh, d.tools())
}

// deleteOldTools leaves those that Docker still runs with.
func (d macDocker) deleteOldTools(ctx context.Context) {
	found, _ := filepath.Glob(filepath.Join(d.root(), "tools", "*"))
	for _, folder := range found {
		running, err := output(ctx, "/bin/ps", "-axo", "command=")
		if err == nil && folder != d.tools() && !strings.Contains(running, folder+"/") {
			_ = os.RemoveAll(folder)
		}
	}
}

// prepareFolders gives Docker's user its folders. Its group, which the chats are in, gets as far as the
// socket. The virtual machine must be able to list the folder that it shares.
func (d macDocker) prepareFolders(ctx context.Context) error {
	id := firstUserID + dockerNumber
	for folder, mode := range map[string]os.FileMode{d.home(): 0o700, d.run(): 0o750} {
		if err := errors.Join(os.MkdirAll(folder, mode), os.Chmod(folder, mode), os.Chown(folder, id, id)); err != nil {
			return err
		}
	}
	// launchd opens the log as Docker's user, who cannot put anything else in its place in this folder.
	log, err := os.OpenFile(d.log(), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if err := errors.Join(log.Chown(id, id), log.Close()); err != nil {
		return err
	}
	return d.enterChats(ctx)
}

// enterChats lets Docker's user see the chats' folder. The chats that run have entries there too.
func (d macDocker) enterChats(ctx context.Context) error {
	entries := accountLauncher{d.layout}.access()
	return entries.locked(func() error {
		return errors.Join(os.MkdirAll(d.layout.Chats(), 0o700),
			entries.add(ctx, d.layout.Chats(), accountName(dockerNumber), aclPass))
	})
}

// runDocker starts the virtual machine and stays for as long as it runs. Lima makes Docker's socket
// for its own user only, and again whenever it connects anew, so a loop opens it to the group. If only
// Colima died, its virtual machine still runs, and Colima would leave at once because of that.
const runDocker = `"$1" stop --force; (while :; do [ -S "$0" ] && /bin/chmod 660 "$0"; /bin/sleep 2; done) & exec "$@"`

// definition has no ProcessType, unlike that of SAM's service: when the Mac is busy, what chats do with
// Xcode goes first.
func (d macDocker) definition(settings dockerSettings) string {
	arguments := []string{"/bin/sh", "-c", runDocker, d.socket(),
		filepath.Join(d.tools(), "bin", "colima"), "start", "--foreground", "--vm-type", "vz", "--mount-type", "virtiofs",
		"--cpu", strconv.Itoa(settings.CPUs), "--memory", strconv.Itoa(settings.MemoryGB), "--disk", strconv.Itoa(settings.DiskGB),
		// In place of the home of whoever runs it.
		"--mount", d.layout.Chats() + ":w", "--ssh-config=false", "--activate=false"}
	environment := [][2]string{{"HOME", d.home()}, {"COLIMA_HOME", d.run()}, {"LIMA_HOME", filepath.Join(d.home(), "lima")},
		{"USER", accountName(dockerNumber)}, {"PATH", filepath.Join(d.tools(), "bin") + ":" + d.client() + ":/usr/bin:/bin:/usr/sbin:/sbin"}}
	escape := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
	text := strings.Builder{}
	for _, argument := range arguments {
		text.WriteString("<string>" + escape.Replace(argument) + "</string>")
	}
	variables := strings.Builder{}
	for _, value := range environment {
		variables.WriteString("<key>" + value[0] + "</key><string>" + escape.Replace(value[1]) + "</string>")
	}
	name := accountName(dockerNumber)
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>` + dockerServiceName + `</string>
<key>UserName</key><string>` + name + `</string><key>GroupName</key><string>` + name + `</string>
<key>ProgramArguments</key><array>` + text.String() + `</array>
<key>EnvironmentVariables</key><dict>` + variables.String() + `</dict>
<key>WorkingDirectory</key><string>` + d.home() + `</string><key>Umask</key><integer>` + strconv.Itoa(0o027) + `</integer>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ExitTimeOut</key><integer>` + strconv.Itoa(int(dockerStopTimeout.Seconds())) + `</integer>
<key>StandardOutPath</key><string>` + d.log() + `</string>
<key>StandardErrorPath</key><string>` + d.log() + `</string>
</dict></plist>
`
}

// keep runs Docker again after the Mac started. launchd does not do that by itself, because SAM's
// service first has to close the cloud metadata network to it. After an update of SAM, keep fetches the
// new programs meanwhile. Docker takes them when it starts the next time.
func (d macDocker) keep(ctx context.Context) {
	for delay := warmRetryMin; ctx.Err() == nil && d.on(); delay = min(2*delay, warmRetryMax) {
		err := d.locked(func() error { return d.renew(ctx) })
		if err == nil {
			return
		}
		slog.Warn("machine: Docker is not running or not up to date, trying again", "in", delay, "error", err)
		pause(ctx, delay)
	}
}

func (d macDocker) renew(ctx context.Context) error {
	if !d.on() { // switched off while this waited
		return nil
	}
	var settings dockerSettings
	if err := readJSON(d.settingsFile(), &settings); err != nil {
		return err
	}
	if !daemonRuns(ctx, dockerServiceName) {
		if err := startDaemon(ctx, dockerServiceName, d.service()); err != nil {
			return err
		}
	}
	if err := d.install(ctx); err != nil {
		return fmt.Errorf("%w: %w", errDockerDownload, err)
	}
	d.deleteOldTools(ctx)
	return renewDefinition(d.service(), d.definition(settings))
}

// colimaDone is what Colima logs when it has nothing left to do. Docker answers some seconds earlier,
// while it cannot look up names yet, and Colima then starts it once more.
const colimaDone = "keeping Colima in the foreground"

// await is over once Docker is ready to use: Colima is done with it, it answers, and its socket is open
// to the chats. The log is of this start (prepareFolders).
func (d macDocker) await(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, dockerStartTimeout)
	defer cancel()
	for {
		answer, stop := context.WithTimeout(ctx, dockerAnswerTimeout)
		_, err := d.ask(answer, "info")
		stop()
		if ctx.Err() != nil {
			return errors.Join(ctx.Err(), err)
		}
		if err == nil && d.settled() {
			return nil
		}
		pause(ctx, dockerPollInterval)
	}
}

func (d macDocker) settled() bool {
	log, _ := os.ReadFile(d.log())
	socket, err := os.Stat(d.socket())
	return err == nil && socket.Mode().Perm()&0o060 == 0o060 && bytes.Contains(log, []byte(colimaDone))
}

func (d macDocker) stop(ctx context.Context) error {
	if err := stopDaemon(ctx, dockerServiceName); err != nil {
		return err
	}
	return accountLauncher{layout: d.layout}.kill(ctx, dockerNumber)
}

// remove takes Docker off the Mac, with everything in it. Its user stays, empty, until SAM goes too.
func (d macDocker) remove(ctx context.Context) error {
	if !exists(d.root()) && !exists(d.removing()) {
		return nil
	}
	return d.locked(func() error { return d.clear(ctx) })
}

func (d macDocker) clear(ctx context.Context) error {
	if err := os.WriteFile(d.removing(), nil, 0o600); err != nil {
		return err
	}
	// First, so that no chat starts with a Docker that is about to go.
	if err := unlessAbsent(os.Remove(d.settingsFile())); err != nil {
		return err
	}
	if err := d.stop(ctx); err != nil {
		return err
	}
	if err := errors.Join(os.RemoveAll(d.unfinished()), removeLocked(ctx, d.root()),
		accountLauncher{d.layout}.access().dismiss(ctx, dockerNumber)); err != nil {
		return err
	}
	return os.Remove(d.removing())
}
