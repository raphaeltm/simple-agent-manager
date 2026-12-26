package cache

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strings"

	"github.com/workspace/vm-agent/internal/container"
)

// userImageSuffix marks the image the devcontainer CLI derives to match the user's UID. It drops
// BuildKit's cache metadata; the image it was derived from, without the suffix, still has it.
const userImageSuffix = "-uid"

type localImage struct {
	name      string
	id        string
	layers    string
	sizeBytes int64
}

// builtImage finds the image the devcontainer CLI built for the container with this label.
func builtImage(ctx context.Context, labelKey, labelValue string) (localImage, error) {
	output, err := docker(ctx, "ps", "-q", "--filter", fmt.Sprintf("label=%s=%s", labelKey, labelValue))
	if err != nil {
		return localImage{}, fmt.Errorf("find devcontainer: %w", err)
	}
	containers := strings.Fields(output)
	if len(containers) == 0 {
		return localImage{}, errors.New("no running devcontainer to store")
	}
	output, err = docker(ctx, "inspect", "--type", "container", "--format", "{{.Config.Image}}", containers[0])
	if err != nil {
		return localImage{}, fmt.Errorf("find devcontainer image: %w", err)
	}
	name := strings.TrimSpace(output)
	if base := strings.TrimSuffix(name, userImageSuffix); base != name {
		if image, err := inspectImage(ctx, base); err == nil {
			return image, nil
		}
	}
	return inspectImage(ctx, name)
}

func inspectImage(ctx context.Context, name string) (localImage, error) {
	output, err := docker(ctx, "image", "inspect", "--format", `{"id":{{json .Id}},"size":{{.Size}},"layers":{{json .RootFS.Layers}}}`, "--", name)
	if err != nil {
		return localImage{}, fmt.Errorf("inspect devcontainer image: %w", err)
	}
	var image struct {
		ID     string   `json:"id"`
		Size   int64    `json:"size"`
		Layers []string `json:"layers"`
	}
	if err := json.Unmarshal([]byte(output), &image); err != nil || image.ID == "" || len(image.Layers) == 0 {
		return localImage{}, errors.New("inspect devcontainer image: unexpected output")
	}
	return localImage{name: name, id: image.ID, layers: layersFingerprint(image.Layers), sizeBytes: image.Size}, nil
}

func imageExists(ctx context.Context, id string) bool {
	if id == "" {
		return false
	}
	_, err := inspectImage(ctx, id)
	return err == nil
}

func exportImage(ctx context.Context, name, path string) error {
	if _, err := docker(ctx, "save", "--output", path, "--", name); err != nil {
		return fmt.Errorf("export devcontainer image: %w", err)
	}
	return nil
}

func docker(ctx context.Context, args ...string) (string, error) {
	output, err := exec.CommandContext(ctx, container.DockerCLIPath(), args...).Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return "", fmt.Errorf("docker %s: %w: %s", args[0], err, strings.TrimSpace(string(exit.Stderr)))
		}
		return "", fmt.Errorf("docker %s: %w", args[0], err)
	}
	return string(output), nil
}
