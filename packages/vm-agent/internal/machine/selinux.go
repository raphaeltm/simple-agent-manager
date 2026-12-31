package machine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"github.com/opencontainers/selinux/go-selinux"
	"github.com/opencontainers/selinux/go-selinux/label"
)

func dockerUsesSELinux(ctx context.Context) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, containerQueryTimeout)
	defer cancel()
	answer, err := output(ctx, "docker", "info", "--format", "{{json .SecurityOptions}}")
	if err != nil {
		return false, err
	}
	var options []string
	if err := json.Unmarshal([]byte(answer), &options); err != nil {
		return false, fmt.Errorf("read Docker security options: %w", err)
	}
	if options == nil {
		return false, errors.New("Docker did not report its security options")
	}
	enabled := slices.Contains(options, "name=selinux")
	var seccomp []string
	for _, option := range options {
		if strings.HasPrefix(option, "name=seccomp") {
			seccomp = append(seccomp, option)
		}
	}
	if enabled && !slices.Equal(seccomp, []string{"name=seccomp,profile=builtin"}) {
		return false, errors.New("SAM's SELinux workspaces require Docker's built-in seccomp profile")
	}
	return enabled, nil
}

// Only the already-enumerated SAM bind mounts pass here. Shared labels retain read-only mounts;
// neither the owner's home nor SAM's private state directory is a mount source.
func sharedSELinuxMounts(args []string, enabled bool) []string {
	if !enabled {
		return args
	}
	for i := 1; i < len(args); i++ {
		if args[i-1] == "--volume" {
			if strings.Count(args[i], ":") == 1 {
				args[i] += ":z"
			} else {
				args[i] += ",z"
			}
		}
	}
	return args
}

var slotMCSLevel = regexp.MustCompile(`^s0:c([0-9]{1,4}),c([0-9]{1,4})$`)

func slotSELinuxLevel(ctx context.Context, container string) (string, error) {
	answer, err := output(ctx, "docker", "inspect", "--format", "{{.ProcessLabel}}", container)
	if err != nil {
		return "", err
	}
	return validatedSlotLevel(answer)
}

func validatedSlotLevel(answer string) (string, error) {
	parsed, err := selinux.NewContext(answer)
	if err != nil {
		return "", errors.New("the workspace has no valid SELinux context")
	}
	level := parsed["level"]
	parts := slotMCSLevel.FindStringSubmatch(level)
	if len(parts) != 3 {
		return "", errors.New("the workspace has no private SELinux categories")
	}
	first, _ := strconv.Atoi(parts[1])
	second, _ := strconv.Atoi(parts[2])
	if first >= 1024 || second >= 1024 || first == second {
		return "", errors.New("the workspace has invalid SELinux categories")
	}
	return level, nil
}

// A broker's kernel socket label is separate from the filesystem socket label. Reuse the regular
// paired-container policy for this socket alone, at the shared level; slot processes retain their random
// categories. The existing per-slot secret still authorizes every broker call.
func listenForLauncher(ctx context.Context, l launcher, layout Layout) (net.Listener, error) {
	return listenLabelled(l, func(listen listenFunc) (net.Listener, error) { return listenForSlotsWith(ctx, layout, listen) })
}

type listenFunc func(network, address string) (net.Listener, error)

func listenLabelled(l launcher, open func(listenFunc) (net.Listener, error)) (net.Listener, error) {
	c, ok := l.(containerLauncher)
	if !ok || !c.selinux {
		return open(net.Listen)
	}
	process, err := brokerSELinuxContext(label.InitLabels)
	if err != nil {
		return nil, err
	}
	return open(func(network, address string) (net.Listener, error) {
		return listenWithSocketLabel(process, network, address, socketLabelOps{selinux.SocketLabel, selinux.SetSocketLabel, net.Listen})
	})
}

func brokerSELinuxContext(initLabels func([]string) (string, string, error)) (string, error) {
	process, _, err := initLabels([]string{"type:container_userns_t", "level:s0"})
	if err != nil || process == "" {
		return "", errors.New("the Docker SELinux policy has no container socket context")
	}
	return process, nil
}

type socketLabelOps struct {
	current func() (string, error)
	set     func(string) error
	listen  func(string, string) (net.Listener, error)
}

// The temporary context belongs to a dedicated OS thread. A restoration failure ends its locked
// goroutine so Go retires that thread; no unrelated socket may inherit the broker's label.
func listenWithSocketLabel(context, network, address string, ops socketLabelOps) (net.Listener, error) {
	type result struct {
		listener net.Listener
		err      error
	}
	done := make(chan result, 1)
	go func() {
		listener, err := listenOnLabelledThread(context, network, address, ops)
		done <- result{listener, err}
	}()
	r := <-done
	return r.listener, r.err
}

func listenOnLabelledThread(context, network, address string, ops socketLabelOps) (net.Listener, error) {
	runtime.LockOSThread()
	previous, err := ops.current()
	if err != nil {
		runtime.UnlockOSThread()
		return nil, fmt.Errorf("read own socket context: %w", err)
	}
	setErr := ops.set(context)
	var listener net.Listener
	var listenErr error
	if setErr == nil {
		listener, listenErr = ops.listen(network, address)
	}
	if err := ops.set(previous); err != nil {
		if listener != nil {
			_ = listener.Close()
		}
		// Deliberately do not unlock: the goroutine ends and Go retires the contaminated thread.
		return nil, fmt.Errorf("restore own socket context: %w", err)
	}
	runtime.UnlockOSThread()
	if setErr != nil {
		return nil, fmt.Errorf("set broker socket context: %w", setErr)
	}
	return listener, listenErr
}
