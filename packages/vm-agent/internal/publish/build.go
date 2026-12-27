package publish

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os/exec"
	"regexp"
	"sort"
	"strings"

	"github.com/workspace/vm-agent/internal/childenv"
)

const secretInterpolationPlaceholder = "__SAM_CONFIGURED_SECRET_PLACEHOLDER__"
const samDeploymentVolumeNamePatternSource = `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`

var errUnsupportedComposeVolumes = errors.New("unsupported Docker Compose volumes")
var samDeploymentVolumeNamePattern = regexp.MustCompile(samDeploymentVolumeNamePatternSource)

const unsupportedComposeVolumesGuidance = "build_and_publish supports safe named Docker Compose volumes when each service mount references a top-level named volume declaration. Unsupported volume forms remain blocked because they cannot be mapped to SAM provider-backed deployment volumes: host bind mounts, Docker socket mounts, service tmpfs, service volumes_from, anonymous volumes, undeclared named volumes, external volumes, custom volume drivers, and driver options. Replace unsupported mounts with top-level named volumes such as volumes: {data: {}} and service mounts such as data:/app/data before retrying."

// BuildOptions configures a host-side compose build.
type BuildOptions struct {
	// BuildNetwork overrides networking only for build commands on remote DinD.
	// The captured release retains the original service/runtime networks.
	BuildNetwork string

	// WorkspaceDir is the host path of the cloned repo (the compose project
	// root). It is the same directory passed to `devcontainer up`.
	WorkspaceDir string
	// Reference is the release tag the publish targets (e.g. "latest").
	Reference string
	// ComposeCmd is the compose CLI invocation (e.g. "docker compose"). When
	// empty it is auto-detected (v2 "docker compose" preferred, v1
	// "docker-compose" fallback).
	ComposeCmd string
	// BuildEnv is non-secret deployment config supplied to Docker Compose for
	// interpolation during build inventory and build commands.
	BuildEnv map[string]string
	// SecretKeys are deployment config keys that are secret. Values are not
	// available on build nodes; phase-one validation rejects obvious build-field
	// references before running compose.
	SecretKeys []string
	Events     EventSink
	Logger     *slog.Logger
}

// composeConfig is the subset of `docker compose config --format json` we read.
type composeConfig struct {
	Name     string                          `json:"name"`
	Services map[string]composeConfigService `json:"services"`
	Volumes  map[string]json.RawMessage      `json:"volumes"`
}

type composeConfigService struct {
	Image       string          `json:"image"`
	Build       json.RawMessage `json:"build"`
	Volumes     json.RawMessage `json:"volumes"`
	VolumesFrom json.RawMessage `json:"volumes_from"`
	Tmpfs       json.RawMessage `json:"tmpfs"`
}

type composeConfigServiceVolume struct {
	Type   string `json:"type"`
	Source string `json:"source"`
	Target string `json:"target"`
}

type unsupportedComposeVolumesError struct {
	References []string
}

func (e *unsupportedComposeVolumesError) Error() string {
	return fmt.Sprintf("build: unsupported Docker Compose volumes (%s): %s", strings.Join(e.References, ", "), unsupportedComposeVolumesGuidance)
}

func (e *unsupportedComposeVolumesError) Unwrap() error {
	return errUnsupportedComposeVolumes
}

type commandResult struct {
	Stdout []byte
	Stderr string
}

// imageInspect is the subset of `docker image inspect` we read.
type imageInspect struct {
	ID           string   `json:"Id"`
	RepoDigests  []string `json:"RepoDigests"`
	Architecture string   `json:"Architecture"`
	OS           string   `json:"Os"`
	Variant      string   `json:"Variant"`
	Size         int64    `json:"Size"`
}

// Build runs `docker compose build` on the host docker daemon from the
// workspace's compose project, then enumerates the built service images. The
// returned BuildArtifact is the input to Orchestrator.Publish.
func Build(ctx context.Context, opts BuildOptions) (*BuildArtifact, error) {
	log := opts.Logger
	if log == nil {
		log = slog.Default()
	}
	log = log.With("component", "publish-build")

	if strings.TrimSpace(opts.WorkspaceDir) == "" {
		return nil, fmt.Errorf("build: workspace dir required")
	}

	composeCmd := strings.TrimSpace(opts.ComposeCmd)
	if composeCmd == "" {
		detected, err := detectComposeCmd(ctx, opts.WorkspaceDir)
		if err != nil {
			return nil, err
		}
		composeCmd = detected
	}
	log.Info("host compose build starting",
		"workspaceDir", opts.WorkspaceDir,
		"composeCmd", composeCmd,
		"reference", opts.Reference)
	if opts.Events != nil {
		opts.Events.Event(ctx, Event{Status: "validating", CurrentStep: "compose_config", EventType: "publish.compose_config.started", Message: "validating compose configuration"})
	}

	templateCfg, err := loadComposeTemplateConfig(ctx, composeCmd, opts.WorkspaceDir)
	if err != nil {
		log.Error("compose template validation failed",
			"composeCmd", composeCmd, "workspaceDir", opts.WorkspaceDir, "error", err)
		return nil, err
	}
	if err := validateComposeVolumeSafety(templateCfg); err != nil {
		log.Error("compose template uses unsupported volume features", "error", err)
		if opts.Events != nil {
			opts.Events.Event(ctx, Event{
				Status:       "failed",
				CurrentStep:  "compose_config",
				Level:        "error",
				EventType:    "publish.compose_config.failed",
				Message:      "compose configuration uses unsupported volume features",
				ErrorMessage: err.Error(),
				ErrorCode:    "unsupported_compose_volumes",
				Retryable:    false,
			})
		}
		return nil, err
	}
	if err := validateNoSecretRefsInBuildFields(templateCfg, opts.SecretKeys); err != nil {
		log.Error("compose template uses deployment secrets in build-time fields", "error", err)
		return nil, err
	}

	composeEnv := buildComposeCommandEnv(opts.BuildEnv, opts.SecretKeys)
	cfg, err := loadComposeConfig(ctx, composeCmd, opts.WorkspaceDir, composeEnv)
	if err != nil {
		// `docker compose config --format json` is the validation gate. If it
		// fails the error wraps the compose CLI stderr (invalid schema,
		// unsupported field, parse error) — log it so the real failure is
		// captured without re-running.
		log.Error("compose config validation failed",
			"composeCmd", composeCmd, "workspaceDir", opts.WorkspaceDir, "error", err)
		return nil, err
	}
	log.Debug("compose config validated",
		"project", cfg.Name, "serviceCount", len(cfg.Services))
	if opts.Events != nil {
		opts.Events.Event(ctx, Event{Status: "validating", CurrentStep: "compose_config", EventType: "publish.compose_config.completed", Message: "compose configuration validated", Detail: map[string]any{"serviceCount": len(cfg.Services)}})
	}

	// Only services with a `build` section produce images we upload. Services
	// without build (e.g. postgres:15) are pulled by the deployment node.
	type buildTarget struct {
		service string
		image   string
	}
	var targets []buildTarget
	// skipped records every service that lacks a build section, with the reason,
	// so a failed build (no targets) can explain itself with hard data instead
	// of a bare error. Sorted names keep the diagnostic stable across runs.
	type skippedService struct {
		service string
		image   string
		reason  string
	}
	var skipped []skippedService
	serviceNames := make([]string, 0, len(cfg.Services))
	for name := range cfg.Services {
		serviceNames = append(serviceNames, name)
	}
	sort.Strings(serviceNames)
	for _, name := range serviceNames {
		svc := cfg.Services[name]
		image := strings.TrimSpace(svc.Image)
		hasBuild := len(svc.Build) > 0 && string(svc.Build) != "null"
		log.Debug("compose service parsed",
			"project", cfg.Name,
			"service", name,
			"image", image,
			"hasBuild", hasBuild)
		if !hasBuild {
			reason := "no build section"
			if image == "" {
				reason = "no build section and no image"
			}
			skipped = append(skipped, skippedService{service: name, image: image, reason: reason})
			continue
		}
		if image == "" {
			// Compose's default generated name when `image:` is omitted.
			image = fmt.Sprintf("%s-%s", cfg.Name, name)
		}
		targets = append(targets, buildTarget{service: name, image: image})
	}
	if len(targets) == 0 {
		// Emit the full service inventory at Error level: this is the single
		// most common real-repo failure (every service is image:/provider:-only
		// with no build section), and the inventory is the hard data needed to
		// diagnose it without re-running.
		inventory := make([]string, 0, len(skipped))
		for _, s := range skipped {
			inventory = append(inventory, fmt.Sprintf("%s(image=%q, %s)", s.service, s.image, s.reason))
		}
		log.Error("compose build has no buildable services",
			"project", cfg.Name,
			"workspaceDir", opts.WorkspaceDir,
			"serviceCount", len(cfg.Services),
			"services", strings.Join(serviceNames, ","),
			"skipped", strings.Join(inventory, "; "))
		return nil, fmt.Errorf(
			"build: no compose services with a build section in %s (services: %s)",
			opts.WorkspaceDir, strings.Join(inventory, "; "))
	}
	// targets is already in deterministic (sorted) order because it is built by
	// iterating the pre-sorted serviceNames slice above.
	log.Debug("compose build targets resolved",
		"project", cfg.Name,
		"targetCount", len(targets),
		"skippedCount", len(skipped))

	log.Debug("running compose build", "composeCmd", composeCmd, "workspaceDir", opts.WorkspaceDir)
	if opts.Events != nil {
		opts.Events.Event(ctx, Event{Status: "building", CurrentStep: "compose_build", EventType: "publish.build.started", Message: "docker compose build started", Detail: map[string]any{"targetCount": len(targets)}})
	}
	if _, err := buildComposeServices(ctx, composeCmd, opts, cfg, composeEnv); err != nil {
		log.Error("compose build command failed", "composeCmd", composeCmd, "error", err)
		return nil, fmt.Errorf("build: docker compose build: %w", err)
	}
	log.Info("host compose build complete", "serviceCount", len(targets))
	if opts.Events != nil {
		opts.Events.Event(ctx, Event{Status: "building", CurrentStep: "compose_build", EventType: "publish.build.completed", Message: "docker compose build completed", Detail: map[string]any{"targetCount": len(targets)}})
	}

	log.Debug("capturing resolved compose config", "composeCmd", composeCmd)
	composeYAML, err := runCompose(ctx, composeCmd, opts.WorkspaceDir, nil, "config", "--no-interpolate")
	if err != nil {
		log.Error("compose config command failed", "composeCmd", composeCmd, "error", err)
		return nil, fmt.Errorf("build: docker compose config: %w", err)
	}

	services := make([]BuiltService, 0, len(targets))
	for _, t := range targets {
		built := BuiltService{ServiceName: t.service, LocalRef: t.image}
		inspect, err := inspectImage(ctx, t.image)
		if err != nil {
			log.Warn("image inspect failed; proceeding without metadata",
				"service", t.service, "image", t.image, "error", err)
		} else {
			built.Size = inspect.Size
			if inspect.Architecture != "" || inspect.OS != "" || inspect.Variant != "" {
				built.Platform = &Platform{
					Architecture: inspect.Architecture,
					OS:           inspect.OS,
					Variant:      inspect.Variant,
				}
			}
		}
		services = append(services, built)
	}

	return &BuildArtifact{
		Reference:   opts.Reference,
		ComposeYAML: composeYAML,
		Services:    services,
	}, nil
}

// detectComposeCmd prefers compose v2 ("docker compose") and falls back to v1
// ("docker-compose").
func detectComposeCmd(ctx context.Context, dir string) (string, error) {
	if _, err := runCommand(ctx, dir, nil, "docker", "compose", "version"); err == nil {
		return "docker compose", nil
	}
	if _, err := runCommand(ctx, dir, nil, "docker-compose", "version"); err == nil {
		return "docker-compose", nil
	}
	return "", fmt.Errorf("build: no docker compose (v2) or docker-compose (v1) available")
}

func loadComposeConfig(ctx context.Context, composeCmd, dir string, env map[string]string) (*composeConfig, error) {
	out, err := runCompose(ctx, composeCmd, dir, env, "config", "--format", "json")
	if err != nil {
		return nil, fmt.Errorf("build: docker compose config --format json: %w", err)
	}
	var cfg composeConfig
	if err := json.Unmarshal(out, &cfg); err != nil {
		return nil, fmt.Errorf("build: parse compose config json: %w", err)
	}
	return &cfg, nil
}

func loadComposeTemplateConfig(ctx context.Context, composeCmd, dir string) (*composeConfig, error) {
	out, err := runCompose(ctx, composeCmd, dir, nil, "config", "--no-interpolate", "--format", "json")
	if err != nil {
		return nil, fmt.Errorf("build: docker compose config --no-interpolate --format json: %w", err)
	}
	var cfg composeConfig
	if err := json.Unmarshal(out, &cfg); err != nil {
		return nil, fmt.Errorf("build: parse compose template json: %w", err)
	}
	return &cfg, nil
}

func buildComposeCommandEnv(buildEnv map[string]string, secretKeys []string) map[string]string {
	keys := normalizedSecretKeys(secretKeys)
	if len(buildEnv) == 0 && len(keys) == 0 {
		return nil
	}
	env := make(map[string]string, len(buildEnv)+len(keys))
	for key, value := range buildEnv {
		env[key] = value
	}
	// Compose validates the whole file during build commands, including
	// runtime-only environment fields. Secret values are never available here,
	// so configured secret keys get non-sensitive placeholders after the
	// template has rejected their use in image/build fields.
	for _, key := range keys {
		env[key] = secretInterpolationPlaceholder
	}
	return env
}

func validateNoSecretRefsInBuildFields(cfg *composeConfig, secretKeys []string) error {
	keys := normalizedSecretKeys(secretKeys)
	if len(keys) == 0 || cfg == nil {
		return nil
	}
	serviceNames := make([]string, 0, len(cfg.Services))
	for name := range cfg.Services {
		serviceNames = append(serviceNames, name)
	}
	sort.Strings(serviceNames)
	for _, serviceName := range serviceNames {
		svc := cfg.Services[serviceName]
		for _, key := range keys {
			if containsEnvReference(svc.Image, key) {
				return fmt.Errorf("build: service %s image references secret interpolation key %s; deployment secrets cannot be used in build/image fields", serviceName, key)
			}
			if containsEnvReference(string(svc.Build), key) {
				return fmt.Errorf("build: service %s build section references secret interpolation key %s; deployment secrets cannot be used in build fields", serviceName, key)
			}
		}
	}
	return nil
}

func validateComposeVolumeSafety(cfg *composeConfig) error {
	if cfg == nil {
		return nil
	}

	refs := make(map[string]bool)
	declaredVolumes := make(map[string]bool, len(cfg.Volumes))
	for name, raw := range cfg.Volumes {
		name = strings.TrimSpace(name)
		if name == "" {
			refs["top-level:<empty>: invalid volume name"] = true
			continue
		}
		if !samDeploymentVolumeNamePattern.MatchString(name) {
			refs["top-level:"+name+": invalid volume name"] = true
			continue
		}
		declaredVolumes[name] = true
		topLevelRefs, err := unsupportedTopLevelVolumeReferences(name, raw)
		if err != nil {
			return err
		}
		for _, ref := range topLevelRefs {
			refs[ref] = true
		}
	}

	serviceNames := make([]string, 0, len(cfg.Services))
	for name := range cfg.Services {
		serviceNames = append(serviceNames, name)
	}
	sort.Strings(serviceNames)
	for _, serviceName := range serviceNames {
		serviceRefs, err := unsupportedServiceVolumeReferences(serviceName, cfg.Services[serviceName].Volumes, declaredVolumes)
		if err != nil {
			return err
		}
		for _, ref := range serviceRefs {
			refs[ref] = true
		}
		volumesFromRefs, err := unsupportedStringOrListReferences(
			serviceName,
			"volumes_from",
			cfg.Services[serviceName].VolumesFrom,
		)
		if err != nil {
			return err
		}
		for _, ref := range volumesFromRefs {
			refs[ref] = true
		}
		tmpfsRefs, err := unsupportedStringOrListReferences(
			serviceName,
			"tmpfs",
			cfg.Services[serviceName].Tmpfs,
		)
		if err != nil {
			return err
		}
		for _, ref := range tmpfsRefs {
			refs[ref] = true
		}
	}

	if len(refs) == 0 {
		return nil
	}
	references := make([]string, 0, len(refs))
	for ref := range refs {
		references = append(references, ref)
	}
	sort.Strings(references)
	return &unsupportedComposeVolumesError{References: references}
}

func unsupportedTopLevelVolumeReferences(name string, raw json.RawMessage) ([]string, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil, nil
	}

	var config map[string]json.RawMessage
	if err := json.Unmarshal(raw, &config); err != nil {
		return nil, fmt.Errorf("build: parse compose top-level volume %s: %w", name, err)
	}

	refs := make([]string, 0)
	for key, value := range config {
		key = strings.TrimSpace(key)
		switch key {
		case "", "name":
			continue
		case "x-sam-size-hint-mb":
			if !isPositiveJSONNumber(value) {
				refs = append(refs, "top-level:"+name+".x-sam-size-hint-mb")
			}
		default:
			refs = append(refs, "top-level:"+name+"."+key)
		}
	}
	sort.Strings(refs)
	return refs, nil
}

func isPositiveJSONNumber(raw json.RawMessage) bool {
	var value float64
	if err := json.Unmarshal(raw, &value); err != nil {
		return false
	}
	return value > 0
}

func unsupportedStringOrListReferences(serviceName, fieldName string, raw json.RawMessage) ([]string, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil, nil
	}

	var entries []string
	if err := json.Unmarshal(raw, &entries); err == nil {
		return unsupportedServiceFieldReferences(serviceName, fieldName, entries), nil
	}

	var single string
	if err := json.Unmarshal(raw, &single); err != nil {
		return nil, fmt.Errorf("build: parse compose %s for service %s: %w", fieldName, serviceName, err)
	}
	return unsupportedServiceFieldReferences(serviceName, fieldName, []string{single}), nil
}

func unsupportedServiceFieldReferences(serviceName, fieldName string, entries []string) []string {
	refs := make([]string, 0, len(entries))
	for _, entry := range entries {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			entry = "unspecified"
		}
		refs = append(refs, serviceName+":"+fieldName+":"+entry)
	}
	sort.Strings(refs)
	return refs
}

func unsupportedServiceVolumeReferences(serviceName string, raw json.RawMessage, declaredVolumes map[string]bool) ([]string, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil, nil
	}

	var entries []composeConfigServiceVolume
	if err := json.Unmarshal(raw, &entries); err != nil {
		var shortEntries []string
		if json.Unmarshal(raw, &shortEntries) != nil {
			return nil, fmt.Errorf("build: parse compose volumes for service %s: %w", serviceName, err)
		}
		return unsupportedShortVolumeReferences(serviceName, shortEntries, declaredVolumes), nil
	}

	return unsupportedStructuredVolumeReferences(serviceName, entries, declaredVolumes), nil
}

func unsupportedStructuredVolumeReferences(serviceName string, entries []composeConfigServiceVolume, declaredVolumes map[string]bool) []string {
	refs := make([]string, 0, len(entries))
	for _, entry := range entries {
		source := strings.TrimSpace(entry.Source)
		volumeType := strings.TrimSpace(strings.ToLower(entry.Type))
		if source == "" {
			refs = append(refs, serviceName+":"+anonymousVolumeSource(entry.Target))
			continue
		}
		if volumeType != "" && volumeType != "volume" {
			refs = append(refs, serviceName+":"+source+" ("+volumeType+")")
			continue
		}
		if isHostPathVolumeSource(source) {
			refs = append(refs, serviceName+":"+source)
			continue
		}
		if !samDeploymentVolumeNamePattern.MatchString(source) {
			refs = append(refs, serviceName+":"+source+" (invalid volume name)")
			continue
		}
		if !declaredVolumes[source] {
			refs = append(refs, serviceName+":"+source+" (undeclared named volume)")
			continue
		}
	}
	sort.Strings(refs)
	return refs
}

func unsupportedShortVolumeReferences(serviceName string, entries []string, declaredVolumes map[string]bool) []string {
	refs := make([]string, 0, len(entries))
	for _, spec := range entries {
		if ref, ok := unsupportedShortVolumeReference(serviceName, spec, declaredVolumes); ok {
			refs = append(refs, ref)
		}
	}
	sort.Strings(refs)
	return refs
}

func anonymousVolumeSource(target string) string {
	target = strings.TrimSpace(target)
	if target == "" {
		target = "unknown target"
	}
	return "anonymous at " + target
}

func unsupportedShortVolumeReference(serviceName, spec string, declaredVolumes map[string]bool) (string, bool) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return "", false
	}
	parts := strings.Split(spec, ":")
	if len(parts) == 1 {
		return serviceName + ":anonymous at " + parts[0], true
	}
	source := strings.TrimSpace(parts[0])
	if source == "" {
		return serviceName + ":" + anonymousVolumeSource(parts[1]), true
	}
	if isHostPathVolumeSource(source) {
		return serviceName + ":" + source, true
	}
	if !samDeploymentVolumeNamePattern.MatchString(source) {
		return serviceName + ":" + source + " (invalid volume name)", true
	}
	if !declaredVolumes[source] {
		return serviceName + ":" + source + " (undeclared named volume)", true
	}
	return "", false
}

func isHostPathVolumeSource(source string) bool {
	return strings.HasPrefix(source, "/") || strings.HasPrefix(source, ".") || strings.HasPrefix(source, "~")
}

// IsUnsupportedComposeVolumesError reports whether err came from Compose volume validation.
func IsUnsupportedComposeVolumesError(err error) bool {
	return errors.Is(err, errUnsupportedComposeVolumes)
}

func normalizedSecretKeys(secretKeys []string) []string {
	seen := make(map[string]bool, len(secretKeys))
	keys := make([]string, 0, len(secretKeys))
	for _, key := range secretKeys {
		key = strings.TrimSpace(key)
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func containsEnvReference(value, key string) bool {
	if value == "" || key == "" {
		return false
	}
	for offset := 0; ; {
		idx := strings.Index(value[offset:], "${"+key)
		if idx < 0 {
			break
		}
		end := offset + idx + 2 + len(key)
		if end < len(value) && isComposeBracedReferenceSuffix(value[end]) {
			return true
		}
		offset = end
	}
	for i := 0; i < len(value); i++ {
		if value[i] != '$' || i+1 >= len(value) || value[i+1] == '{' {
			continue
		}
		start := i + 1
		end := start
		for end < len(value) && isEnvIdent(value[end]) {
			end++
		}
		if value[start:end] == key {
			return true
		}
	}
	return false
}

func isComposeBracedReferenceSuffix(ch byte) bool {
	return ch == '}' || ch == ':' || ch == '-' || ch == '?' || ch == '+'
}

func isEnvIdent(ch byte) bool {
	return ch == '_' || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
}

func inspectImage(ctx context.Context, image string) (*imageInspect, error) {
	result, err := runCommand(ctx, "", nil, "docker", "image", "inspect", image)
	if err != nil {
		return nil, err
	}
	var inspected []imageInspect
	if err := json.Unmarshal(result.Stdout, &inspected); err != nil {
		return nil, fmt.Errorf("parse image inspect json: %w", err)
	}
	if len(inspected) == 0 {
		return nil, fmt.Errorf("image inspect %s: empty result", image)
	}
	return &inspected[0], nil
}

// runCompose runs the configured compose CLI (which may be multi-word, e.g.
// "docker compose") for non-build operations. Builds must use runComposeBuild:
// inferring them from an argument position could silently undercount attempts.
func runCompose(ctx context.Context, composeCmd, dir string, env map[string]string, args ...string) ([]byte, error) {
	for _, arg := range append(strings.Fields(composeCmd), args...) {
		if arg == "build" {
			return nil, fmt.Errorf("publish Compose builds require the counted runComposeBuild helper")
		}
	}
	return executeCompose(ctx, composeCmd, dir, env, args...)
}

// runComposeBuild separates global Compose options from build options/services,
// ensuring every build attempt counts even with trailing flags or service names.
func runComposeBuild(ctx context.Context, composeCmd, dir string, env map[string]string, prefixArgs []string, buildArgs ...string) ([]byte, error) {
	args := append(append([]string{}, prefixArgs...), "build")
	args = append(args, buildArgs...)
	composeBuildAttempts.Add(1)
	return executeCompose(ctx, composeCmd, dir, env, args...)
}

// executeCompose is shared only by the guarded config and counted build helpers.
func executeCompose(ctx context.Context, composeCmd, dir string, env map[string]string, args ...string) ([]byte, error) {
	parts := strings.Fields(composeCmd)
	if len(parts) == 0 {
		return nil, fmt.Errorf("empty compose command")
	}
	cmdArgs := append(parts[1:], args...)
	result, err := runCommand(ctx, dir, env, parts[0], cmdArgs...)
	if err != nil {
		return nil, err
	}
	if missing := missingVariableWarnings(result.Stderr); len(missing) > 0 {
		return nil, fmt.Errorf("%s %s: compose reported missing interpolation variables: %s",
			parts[0], strings.Join(cmdArgs, " "), strings.Join(missing, "; "))
	}
	return result.Stdout, nil
}

func runCommand(ctx context.Context, dir string, env map[string]string, name string, args ...string) (*commandResult, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	// Always set: a nil Env would inherit the full process environment.
	// cmd.Environ() after Dir keeps PWD matching the working directory.
	cmd.Env = mergeEnvForCommand(childenv.Filter(cmd.Environ()), env)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("%s %s: %w (stderr: %s)",
			name, strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return &commandResult{Stdout: stdout.Bytes(), Stderr: stderr.String()}, nil
}

func missingVariableWarnings(stderr string) []string {
	lines := strings.Split(stderr, "\n")
	warnings := make([]string, 0)
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		lower := strings.ToLower(trimmed)
		if trimmed == "" {
			continue
		}
		if strings.Contains(lower, "variable is not set") ||
			strings.Contains(lower, "is not set. defaulting to a blank string") {
			warnings = append(warnings, trimmed)
		}
	}
	return warnings
}

func mergeEnvForCommand(base []string, overrides map[string]string) []string {
	env := make([]string, 0, len(base)+len(overrides))
	seen := make(map[string]bool, len(overrides))
	for _, item := range base {
		key, _, ok := strings.Cut(item, "=")
		if ok {
			if value, exists := overrides[key]; exists {
				env = append(env, fmt.Sprintf("%s=%s", key, value))
				seen[key] = true
				continue
			}
			seen[key] = true
		}
		env = append(env, item)
	}
	for key, value := range overrides {
		if !seen[key] {
			env = append(env, fmt.Sprintf("%s=%s", key, value))
		}
	}
	return env
}
