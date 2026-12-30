package machine

// What chats of a Mac have to do with Docker: see mac_docker.go.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	dockerOpenTimeout = 2 * time.Minute
	dockerEndTimeout  = time.Minute
	// dockerAnswerLimit is far more than the facts of thousands of containers.
	dockerAnswerLimit = 8 << 20
)

// environment is what a chat is told, so that `docker` works as usual there.
func (d macDocker) environment(workspaceID string) []string {
	return []string{"DOCKER_HOST=unix://" + d.socket(), "COMPOSE_PROJECT_NAME=" + composeProject(workspaceID)}
}

// composeProject keeps chats apart that work on the same project. Compose would name both after the
// folder, and one would replace the containers of the other. The end of the id is its random part.
func composeProject(workspaceID string) string {
	return "chat-" + strings.ToLower(tail(workspaceID, 8))
}

// admit has a process of a chat's user start in Docker's group, which no record of the Mac says the
// user is in. macOS keeps a process's own group in the first place of the list and overwrites it.
func (macDocker) admit(cmd *exec.Cmd) {
	as := cmd.SysProcAttr.Credential
	as.Groups = []uint32{as.Gid, firstUserID + dockerNumber}
}

const (
	aclPass = "list,search,readattr,readextattr,readsecurity"
	aclWork = "read,write,execute,append,delete,readattr,writeattr,readextattr,writeextattr,readsecurity," +
		"list,add_file,search,add_subdirectory,delete_child,file_inherit,directory_inherit"
)

// openToDocker lets Docker's user write in the chat's project folder, and the chat in what containers
// make there. New files get both rights by themselves; what is there already needs a pass over all of
// it, once. The right to enter the chat's folder comes last and tells that this is done. The temporary
// folder stays closed to Docker and only hands the rights on, for what the chat moves from there into
// the project. It is new after every sleep. Docker's plugins go where the client looks for them.
//
// It runs as the chat, because a chat can make another name in its folder for a file of root, which root
// would then open to it.
const openToDocker = `/bin/mkdir -p "$HOME/.docker/cli-plugins" && /bin/ln -sfn "$3"/docker-* "$HOME/.docker/cli-plugins/"
chat=$(/usr/bin/id -un)
/bin/chmod -N "$1/run" && /bin/chmod +a "user:$chat allow $5,only_inherit" "$1/run" && /bin/chmod +a "user:$2 allow $5,only_inherit" "$1/run" || exit
case $(/bin/ls -lde "$1") in *" user:$2 "*) exit 0;; esac
/bin/chmod -R +a "user:$chat allow $5" "$1/work"
/bin/chmod -R +a "user:$2 allow $5" "$1/work"
/bin/chmod -N "$1" && /bin/chmod +a "user:$2 allow $4" "$1"`

func (a accountLauncher) openToDocker(ctx context.Context, at place, number int) error {
	d := macDocker{a.layout}
	open := a.as(number, "/bin/sh", "-c", openToDocker, "sh", at.Dir, accountName(dockerNumber), filepath.Join(d.current(), "plugins"), aclPass, aclWork)
	open.Env = []string{"HOME=" + filepath.Join(at.Dir, "home"), "PATH=/usr/bin:/bin"}
	wrong := capped{limit: 2000}
	open.Stderr = &wrong
	if err := runFor(ctx, open, dockerOpenTimeout); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(wrong.String()))
	}
	return nil
}

// unfinished has a file for each number whose last chat may have left something in Docker.
func (d macDocker) unfinished() string { return filepath.Join(d.layout.State(), "docker-unfinished") }

func (d macDocker) note(number int) string {
	return filepath.Join(d.unfinished(), strconv.Itoa(number))
}

// mayHold says whether a container of an earlier chat may still have the number's folder. When Docker
// runs again, so may that container, and it would write in the files of the next chat with the number.
func (d macDocker) mayHold(number int) bool { return d.on() && exists(d.note(number)) }

var finishingEarlier sync.Mutex

// finishEarlier tries again for numbers that no chat has, so that claim can give them out again.
func (a accountLauncher) finishEarlier(ctx context.Context) {
	if !finishingEarlier.TryLock() {
		return
	}
	defer finishingEarlier.Unlock()
	d := macDocker{a.layout}
	for _, number := range a.leftNumbers() {
		if !d.finish(ctx, number) {
			return // Docker does not answer
		}
	}
}

// leftNumbers have a note and no chat. None gets a chat until its note is gone.
func (a accountLauncher) leftNumbers() []int {
	numbering.Lock()
	defer numbering.Unlock()
	taken, err := a.taken()
	if err != nil {
		return nil
	}
	notes, _ := os.ReadDir(macDocker{a.layout}.unfinished())
	var left []int
	for _, note := range notes {
		if number, err := strconv.Atoi(note.Name()); err == nil && !taken[number] {
			left = append(left, number)
		}
	}
	return left
}

// endContainers deletes the containers, volumes and networks of a chat that ended. What a chat started
// without its folder, and without Compose or under a Compose project name of its own, cannot be told from
// what others did, and stays.
func (d macDocker) endContainers(ctx context.Context, number int, workspaceID string) {
	if !d.on() {
		return
	}
	note := d.note(number)
	// There may still be one of an earlier time. A deletion that is tried again asks again, and the
	// project is listed once.
	before, _ := os.ReadFile(note)
	project := composeProject(workspaceID)
	var err error
	if !slices.Contains(strings.Fields(string(before)), project) {
		err = errors.Join(os.MkdirAll(d.unfinished(), 0o700), os.WriteFile(note, append(before, project+"\n"...), 0o600))
	}
	d.finish(ctx, number)
	if err != nil {
		slog.Warn("machine: what a chat left in Docker is not noted", "error", err)
	}
}

// finish deletes what a chat that ended or slept left in Docker, and reports whether nothing is left. If
// Docker does not answer, that is tried again when the chat wakes, or when another one starts.
func (d macDocker) finish(ctx context.Context, number int) bool {
	projects, err := os.ReadFile(d.note(number))
	if err != nil || !d.on() {
		return errors.Is(err, os.ErrNotExist)
	}
	ctx, cancel := context.WithTimeout(ctx, dockerEndTimeout)
	defer cancel()
	for project := range strings.FieldsSeq(string(projects)) {
		if err := deleteContainers(ctx, d.ask, project, filepath.Join(d.layout.Chats(), strconv.Itoa(number))); err != nil {
			slog.Warn("machine: containers of a chat that ended may be left in Docker", "project", project, "error", err)
			return false
		}
	}
	return os.Remove(d.note(number)) == nil
}

// asking runs the Docker client and returns what it says.
type asking func(ctx context.Context, args ...string) (string, error)

func deleteContainers(ctx context.Context, ask asking, project, folder string) error {
	remove := func(ids []string, args ...string) error {
		if len(ids) == 0 {
			return nil
		}
		_, err := ask(ctx, append(args, ids...)...)
		return err
	}
	// One question, because containers of others may end between two.
	known, err := ask(ctx, "ps", "--all", "--no-trunc", "--format", containerFacts)
	if err == nil {
		err = remove(containersOf(known, project, folder), "rm", "--force", "--volumes")
	}
	for _, kind := range []string{"volume", "network"} {
		names, listed := ask(ctx, kind, "ls", "--quiet", "--filter", "label=com.docker.compose.project="+project)
		err = errors.Join(err, listed, remove(strings.Fields(names), kind, "rm"))
	}
	return err
}

const containerFacts = `{{.ID}}|{{.Label "com.docker.compose.project"}}|{{.Mounts}}`

var containerID = regexp.MustCompile(`^[0-9a-f]{12,64}$`)

// containersOf picks the chat's containers: those of its Compose project, and those with its folder.
func containersOf(facts, project, folder string) []string {
	var ids []string
	inside := func(source string) bool { return source == folder || strings.HasPrefix(source, folder+"/") }
	for line := range strings.Lines(facts) {
		fields := strings.SplitN(strings.TrimSpace(line), "|", 3)
		if len(fields) == 3 && containerID.MatchString(fields[0]) &&
			(fields[1] == project || slices.ContainsFunc(strings.Split(fields[2], ","), inside)) {
			ids = append(ids, fields[0])
		}
	}
	return ids
}

// ask runs the Docker client, as Docker's user: the client starts whatever plugins it finds, and a chat
// has a say in what it reads.
func (d macDocker) ask(ctx context.Context, args ...string) (string, error) {
	cmd := accountLauncher{layout: d.layout}.as(dockerNumber, filepath.Join(d.client(), "docker"), append([]string{"--host", "unix://" + d.socket()}, args...)...)
	cmd.Env, cmd.Dir = []string{"HOME=" + d.home(), "PATH=/usr/bin:/bin"}, "/"
	said, wrong := capped{limit: dockerAnswerLimit}, capped{limit: 2000}
	cmd.Stdout, cmd.Stderr = &said, &wrong
	if err := runFor(ctx, cmd, dockerEndTimeout); err != nil {
		return "", fmt.Errorf("docker %s: %w: %s", args[0], err, strings.TrimSpace(wrong.String()))
	}
	return strings.TrimSpace(said.String()), nil
}

// capped refuses more than its limit, which ends the program that writes.
type capped struct {
	bytes.Buffer
	limit int
}

func (c *capped) Write(text []byte) (int, error) {
	if c.Len()+len(text) > c.limit {
		return 0, errors.New("this is too long")
	}
	return c.Buffer.Write(text)
}

// runFor runs a command of a chat's user, which may have put something in its way that takes no end.
func runFor(ctx context.Context, cmd *exec.Cmd, limit time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	cmd.WaitDelay = time.Second // for output that something else still holds open
	if err := cmd.Start(); err != nil {
		return err
	}
	stop := context.AfterFunc(ctx, func() { _ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) })
	defer stop()
	return errors.Join(cmd.Wait(), ctx.Err())
}
