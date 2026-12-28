package machine

// Docker for the chats of a Mac, if the Mac's owner switches it on with `machine docker on`.
//
// Containers need Linux, so there is one virtual Linux machine for the whole Mac. Colima runs it as a
// hidden user of its own, without administrator rights and with nobody signed in. All chats share it:
// one for each chat would take about 2 GB of memory each. The virtual machine gets the chats' project
// folders and nothing else of the Mac. Whoever may use Docker may put any of those into a container, so
// a chat can see the projects of the others. It cannot see their homes, where agents keep what they
// sign in with: those are closed to Docker's user (openToDocker).

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	// dockerNumber is the number of Docker's user, after those of the chats and the installer.
	dockerNumber      = installerNumber + 1
	dockerServiceName = "org.simple-agent-manager.docker"

	// The first start downloads the system of the virtual machine, about 350 MB.
	dockerStartTimeout  = 20 * time.Minute
	dockerStopTimeout   = time.Minute
	dockerPollInterval  = time.Second
	dockerOpenTimeout   = 2 * time.Minute
	dockerAnswerTimeout = 30 * time.Second
	dockerEndTimeout    = time.Minute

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
func (macDocker) service() string        { return "/Library/LaunchDaemons/" + dockerServiceName + ".plist" }
func (d macDocker) on() bool             { return exists(d.settingsFile()) }

// tools has a folder for each set of versions, because Docker and running chats keep the one they
// started with.
func (d macDocker) tools() string {
	digest := sha256.New()
	for _, file := range dockerDownloads {
		digest.Write([]byte(file.SHA256 + file.To))
	}
	return filepath.Join(d.root(), "tools", hex.EncodeToString(digest.Sum(nil))[:12])
}

func (d macDocker) client() string { return filepath.Join(d.tools(), "client") }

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

// complete fills in what the owner did not choose.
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

// switchOn starts Docker, or starts it again with other settings. Chats see it only once it answers.
func (d macDocker) switchOn(ctx context.Context, settings dockerSettings) error {
	if foreign(dockerNumber) {
		return errors.New("another account of this Mac has the user id that SAM runs Docker with")
	}
	step := timer()
	a := accountLauncher{layout: d.layout}
	if err := d.stop(ctx); err != nil {
		return err
	}
	if err := d.install(ctx); err != nil {
		return fmt.Errorf("fetch Docker: %w", err)
	}
	step("programs for Docker ready")
	if err := a.createAccount(ctx, dockerNumber, noHome); err != nil {
		return err
	}
	if err := errors.Join(d.prepareFolders(ctx), os.WriteFile(d.service(), []byte(d.definition(settings)), 0o644)); err != nil {
		return err
	}
	if err := startDaemon(ctx, dockerServiceName, d.service()); err != nil {
		return err
	}
	fmt.Println("sam: starting Docker. The first time takes a few minutes, because it downloads a small Linux.")
	if err := d.await(ctx); err != nil {
		said, _ := os.ReadFile(d.log())
		return errors.Join(fmt.Errorf("docker did not start: %w\n%s", err, tail(strings.TrimSpace(string(said)), 2000)), d.stop(ctx), os.Remove(d.service()), unlessAbsent(os.Remove(d.settingsFile())))
	}
	if err := writeJSONFile(d.settingsFile(), settings); err != nil {
		return err
	}
	step(fmt.Sprintf("Docker is on, with %d processors and up to %d GB of memory", settings.CPUs, settings.MemoryGB))
	fmt.Println("sam: chats that start from now on can use it, and open chats after they slept. All of them share one Docker, so each can see the containers and the project folders of the others.")
	d.deleteOldTools()
	return nil
}

func unlessAbsent(err error) error {
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// install downloads the programs of this version of SAM, if they are not there yet.
func (d macDocker) install(ctx context.Context) error {
	if exists(d.tools()) {
		return nil
	}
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

func (d macDocker) deleteOldTools() {
	found, _ := filepath.Glob(filepath.Join(d.root(), "tools", "*"))
	for _, folder := range found {
		if folder != d.tools() {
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
	// The same entry again would be a second one.
	return errors.Join(command(ctx, "/bin/chmod", "-N", d.layout.Chats()),
		command(ctx, "/bin/chmod", "+a", "user:"+accountName(dockerNumber)+" allow "+aclPass, d.layout.Chats()))
}

// runDocker starts the virtual machine and stays for as long as it runs. Lima makes Docker's socket
// for its own user only, and again whenever it connects anew, so a loop opens it to the group.
const runDocker = `(while :; do [ -S "$0" ] && /bin/chmod 660 "$0"; /bin/sleep 2; done) & exec "$@"`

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

// renew brings Docker's programs and service to this version of SAM. What runs goes on: launchd reads
// the definition when the Mac starts again.
func (d macDocker) renew(ctx context.Context) error {
	if !d.on() {
		return nil
	}
	var settings dockerSettings
	if err := readJSON(d.settingsFile(), &settings); err != nil {
		return err
	}
	if err := d.install(ctx); err != nil {
		return fmt.Errorf("fetch Docker: %w", err)
	}
	return renewDefinition(d.service(), d.definition(settings))
}

// ask runs the Docker client.
func (d macDocker) ask(ctx context.Context, args ...string) (string, error) {
	return output(ctx, filepath.Join(d.client(), "docker"), append([]string{"--host", "unix://" + d.socket()}, args...)...)
}

// await is over once Docker answers and its socket is open to the chats.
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
		if socket, unready := os.Stat(d.socket()); err == nil && unready == nil && socket.Mode().Perm()&0o060 == 0o060 {
			return nil
		}
		pause(ctx, dockerPollInterval)
	}
}

func (d macDocker) stop(ctx context.Context) error {
	if err := stopDaemon(ctx, dockerServiceName); err != nil {
		return err
	}
	return accountLauncher{layout: d.layout}.kill(ctx, dockerNumber)
}

// remove takes Docker off the Mac, with everything in it. Its user stays, empty, until SAM goes too.
func (d macDocker) remove(ctx context.Context) error {
	if !exists(d.root()) && !exists(d.service()) {
		return nil
	}
	// First, so that no chat starts with a Docker that is about to go.
	if err := unlessAbsent(os.Remove(d.settingsFile())); err != nil {
		return err
	}
	if err := d.stop(ctx); err != nil {
		return err
	}
	return errors.Join(unlessAbsent(os.Remove(d.service())), os.RemoveAll(d.root()))
}

// admit has a process of a chat's user start in Docker's group, which no record of the Mac says the
// user is in. macOS keeps a process's own group in the first place of the list and overwrites it.
func (macDocker) admit(cmd *exec.Cmd) {
	as := cmd.SysProcAttr.Credential
	as.Groups = []uint32{as.Gid, firstUserID + dockerNumber}
}

// environment is what a chat is told, so that `docker` works as usual there.
func (d macDocker) environment(number int) []string {
	return []string{"DOCKER_HOST=unix://" + d.socket(), "COMPOSE_PROJECT_NAME=" + composeProject(number)}
}

// composeProject keeps chats apart that work on the same project. Compose would name both after the
// folder, and one would replace the containers of the other.
func composeProject(number int) string { return "chat" + strconv.Itoa(number) }

const (
	aclPass = "list,search,readattr,readextattr,readsecurity"
	aclWork = "read,write,execute,append,delete,readattr,writeattr,readextattr,writeextattr,readsecurity," +
		"list,add_file,search,add_subdirectory,delete_child,file_inherit,directory_inherit"
)

// openToDocker lets Docker's user write in the chat's project folder, and the chat in what containers
// make there. New files get both rights by themselves; the rest is for a folder from before Docker was
// on. The folder itself is last, and tells that all of it is done. The temporary folder stays closed to
// Docker and only hands the rights on, for what the chat moves from there into the project. It also puts
// Docker's plugins where the client looks for them.
//
// It runs as the chat, because a chat can make another name in its folder for a file of root, which root
// would then open to it.
const openToDocker = `/bin/mkdir -p "$HOME/.docker/cli-plugins" && /bin/ln -sfn "$4"/docker-* "$HOME/.docker/cli-plugins/"
case $(/bin/ls -lde "$2") in *" user:$3 "*) exit 0;; esac
chat=$(/usr/bin/id -un)
/bin/chmod -N "$1" "$7"
/bin/chmod +a "user:$3 allow $5" "$1"
/bin/chmod +a "user:$chat allow $6,only_inherit" "$7"
/bin/chmod +a "user:$3 allow $6,only_inherit" "$7"
/usr/bin/find "$2" -mindepth 1 -maxdepth 1 -exec /bin/chmod -R +a "user:$chat allow $6" {} + -exec /bin/chmod -R +a "user:$3 allow $6" {} +
/bin/chmod +a "user:$chat allow $6" "$2" && /bin/chmod +a "user:$3 allow $6" "$2"`

func (a accountLauncher) openToDocker(at place, number int) error {
	d := macDocker{a.layout}
	open := a.as(number, "/bin/sh", "-c", openToDocker, "sh", at.Dir, filepath.Join(at.Dir, "work"),
		accountName(dockerNumber), filepath.Join(d.tools(), "plugins"), aclPass, aclWork, filepath.Join(at.Dir, "run"))
	open.Env = []string{"HOME=" + filepath.Join(at.Dir, "home"), "PATH=/usr/bin:/bin"}
	return runFor(open, dockerOpenTimeout)
}

// endContainers deletes the containers, volumes and networks of a chat that ended. What a chat started
// without Compose and without its folder cannot be told from what others did, and stays.
func (d macDocker) endContainers(ctx context.Context, number int) {
	if !d.on() {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, dockerEndTimeout)
	defer cancel()
	remove := func(ids []string, args ...string) error {
		if len(ids) == 0 {
			return nil
		}
		_, err := d.ask(ctx, append(args, ids...)...)
		return err
	}
	all, err := d.ask(ctx, "ps", "--all", "--quiet", "--no-trunc")
	if ids := strings.Fields(all); err == nil && len(ids) > 0 {
		var known string
		known, err = d.ask(ctx, append([]string{"inspect", "--type", "container", "--format", containerFacts}, ids...)...)
		if err == nil {
			err = remove(containersOf(known, number, filepath.Join(d.layout.Chats(), strconv.Itoa(number))), "rm", "--force", "--volumes")
		}
	}
	for _, kind := range []string{"volume", "network"} {
		ids, listed := d.ask(ctx, kind, "ls", "--quiet", "--filter", "label=com.docker.compose.project="+composeProject(number))
		err = errors.Join(err, listed)
		if listed == nil {
			err = errors.Join(err, remove(strings.Fields(ids), kind, "rm"))
		}
	}
	if err != nil {
		slog.Warn("machine: containers of a chat that ended may be left in Docker", "error", err)
	}
}

const containerFacts = `{{.Id}}|{{index .Config.Labels "com.docker.compose.project"}}{{range .Mounts}}|{{.Source}}{{end}}`

// containersOf picks the chat's containers: those of its Compose project, and those with its folder.
func containersOf(facts string, number int, folder string) []string {
	var ids []string
	for line := range strings.Lines(facts) {
		fields := strings.Split(strings.TrimSpace(line), "|")
		if len(fields) < 2 {
			continue
		}
		inside := func(source string) bool { return source == folder || strings.HasPrefix(source, folder+"/") }
		if fields[1] == composeProject(number) || slices.ContainsFunc(fields[2:], inside) {
			ids = append(ids, fields[0])
		}
	}
	return ids
}

// runFor runs a command of a chat's user, which may have put something in its way that takes no end.
func runFor(cmd *exec.Cmd, limit time.Duration) error {
	if err := cmd.Start(); err != nil {
		return err
	}
	ending := time.AfterFunc(limit, func() { _ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) })
	defer ending.Stop()
	return cmd.Wait()
}
