# VM Agent Makefile

.PHONY: all build clean test test-integration lint prepare-container prepare-codex-runtime

# Go build settings
BINARY_NAME := vm-agent
GO := go
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo "dev")
BUILD_DATE ?= $(shell date -u +%Y-%m-%dT%H:%M:%SZ)
# The toolchain that actually compiles the binary, never an inherited variable: this
# used to be `GO_VERSION ?=`, and every GitHub workflow exports GO_VERSION='1.26.11'
# for actions/setup-go, so Actions binaries embedded "1.26.11" while the installer
# embedded "go1.26.11" for the same release and the bytes differed.
GO_BUILD_VERSION := $(shell $(GO) env GOVERSION 2>/dev/null)
LDFLAGS_VERSION := -X github.com/workspace/vm-agent/internal/sysinfo.Version=$(VERSION) -X github.com/workspace/vm-agent/internal/sysinfo.BuildDate=$(BUILD_DATE) -X github.com/workspace/vm-agent/internal/sysinfo.GoVersionBuild=$(or $(GO_BUILD_VERSION),unknown)
# -trimpath is load-bearing, not hygiene. The deploy publishes binaries under an
# immutable release key and refuses to overwrite it when the bytes differ
# (scripts/deploy/publish-vm-agent-artifacts.sh). Since the release key now tracks
# agent CONTENT, consecutive deploys reuse one key and must rebuild byte-identically.
# Without -trimpath Go embeds the absolute source directory in the binary, so the
# same source built from two different checkout paths produces different bytes and
# fails that check closed — blocking the whole deploy, since the upload step runs
# before the Worker is published. Verified: identical source, two paths, divergent
# SHA-256 without this flag; identical with it.
# -buildvcs=false is the reproducibility fix. Go stamps vcs.revision/vcs.time/
# vcs.modified into the binary by default (-buildvcs=auto), and vcs.revision is
# the DEPLOY commit — which by design now differs from the release. Staging
# deploy 34597495795 proved it: identical source, identical VERSION and
# BUILD_DATE, -trimpath on, and the upload step still refused the immutable key
# with existing sha256 d43a3698... vs built 5798b56e.... The stamp is also
# actively misleading under content-keyed releases, since it names whichever
# deploy happened to compile the binary rather than the release it belongs to;
# sysinfo.Version carries the identity we actually want.
# CGO_ENABLED=0 (GO_BUILD_ENV) is the third reproducibility fix. With cgo on, a
# native linux/amd64 build links dynamically against the build host's glibc via
# its C toolchain, so the bytes follow the host: the GitHub Actions amd64 binary
# (ubuntu-24.04, gcc present) was "dynamically linked, interpreter
# /lib64/ld-linux-x86-64.so.2", and the installer builder, on a different base
# image, produced different bytes for the same release 7adca9aa... and was
# refused on 2026-12-09. Cross builds (arm64) were already cgo-off. Nothing in
# the agent needs cgo: there is no `import "C"`, SQLite is modernc.org/sqlite,
# and the only cgo-capable packages linked are stdlib net and os/user, whose
# pure-Go paths read /etc/resolv.conf, /etc/hosts, /etc/passwd and /etc/group.
# It is set per build recipe, not exported, because `go test -race` needs cgo,
# and on the recipe line so a caller's CGO_ENABLED=1 cannot override it.
# GOAMD64/GOARM64 are pinned to Go's defaults for the same reason: an inherited
# value would change the instruction set, and the bytes, for one release key.
# scripts/ci/verify-vm-agent-reproducible-build.sh proves static, host-independent bytes.
GO_BUILD_ENV := CGO_ENABLED=0 GOAMD64=v1 GOARM64=v8.0
GOFLAGS := -trimpath -buildvcs=false -ldflags="-s -w $(LDFLAGS_VERSION)"
# GOFLAGS is a make variable here, not go's environment variable. Make re-exports a
# variable that also exists in the environment, so an inherited GOFLAGS would hand
# go this value (and break the build) or, if unset here, inject the caller's flags.
unexport GOFLAGS
CONTAINER_ARTIFACT_DIR ?= ../../apps/api/container-artifacts

# Platforms
PLATFORMS := linux/amd64 linux/arm64 darwin/amd64 darwin/arm64

# Default target
all: build

# Build Go binary
build:
	$(GO_BUILD_ENV) $(GO) build $(GOFLAGS) -o bin/$(BINARY_NAME) .

# Build for all platforms
build-all:
	@for platform in $(PLATFORMS); do \
		GOOS=$$(echo $$platform | cut -d/ -f1); \
		GOARCH=$$(echo $$platform | cut -d/ -f2); \
		echo "Building: bin/$(BINARY_NAME)-$$GOOS-$$GOARCH"; \
		$(GO_BUILD_ENV) GOOS=$$GOOS GOARCH=$$GOARCH $(GO) build $(GOFLAGS) -o bin/$(BINARY_NAME)-$$GOOS-$$GOARCH . || exit 1; \
		echo "Built: bin/$(BINARY_NAME)-$$GOOS-$$GOARCH"; \
	done

# Build for Linux AMD64 (most common for VMs)
build-linux-amd64:
	$(GO_BUILD_ENV) GOOS=linux GOARCH=amd64 $(GO) build $(GOFLAGS) -o bin/$(BINARY_NAME)-linux-amd64 .

# Build the exact binary Wrangler bakes into the raw Cloudflare Container image.
# VERSION/BUILD_DATE default locally and are pinned by deploy-reusable.yml.
prepare-codex-runtime:
	@bash ../../scripts/deploy/prepare-codex-runtime-artifact.sh "$(CONTAINER_ARTIFACT_DIR)"

prepare-builder:
	@mkdir -p $(CONTAINER_ARTIFACT_DIR)
	$(GO_BUILD_ENV) GOOS=linux GOARCH=amd64 $(GO) build $(GOFLAGS) -o $(CONTAINER_ARTIFACT_DIR)/sam-builder-linux-amd64 ./cmd/sam-builder

prepare-container: prepare-codex-runtime build-linux-amd64 prepare-builder
	@mkdir -p $(CONTAINER_ARTIFACT_DIR)
	@cp bin/$(BINARY_NAME)-linux-amd64 $(CONTAINER_ARTIFACT_DIR)/vm-agent-linux-amd64
	@cp internal/acp/opencode_install.sh $(CONTAINER_ARTIFACT_DIR)/install-opencode.sh
	@chmod 0755 $(CONTAINER_ARTIFACT_DIR)/vm-agent-linux-amd64
	@if command -v sha256sum >/dev/null 2>&1; then \
		SHA256=$$(sha256sum $(CONTAINER_ARTIFACT_DIR)/vm-agent-linux-amd64 | cut -d' ' -f1); \
	elif command -v shasum >/dev/null 2>&1; then \
		SHA256=$$(shasum -a 256 $(CONTAINER_ARTIFACT_DIR)/vm-agent-linux-amd64 | cut -d' ' -f1); \
	else \
		echo "ERROR: neither sha256sum nor shasum is available" >&2; exit 1; \
	fi; \
		printf '{"version":"%s","buildDate":"%s","sha256":"sha256:%s"}\n' \
		  '$(VERSION)' '$(BUILD_DATE)' "$$SHA256" > $(CONTAINER_ARTIFACT_DIR)/vm-agent-version.json

# Build for Linux ARM64
build-linux-arm64:
	$(GO_BUILD_ENV) GOOS=linux GOARCH=arm64 $(GO) build $(GOFLAGS) -o bin/$(BINARY_NAME)-linux-arm64 .

# Build for Macs with Apple silicon, which people add as their own machines
build-darwin-arm64:
	$(GO_BUILD_ENV) GOOS=darwin GOARCH=arm64 $(GO) build $(GOFLAGS) -o bin/$(BINARY_NAME)-darwin-arm64 .

# Run tests
test:
	$(GO) test -race -v ./...

# Run integration tests (requires Docker and optionally devcontainer CLI)
test-integration:
	$(GO) test -v -tags integration -timeout 10m ./internal/bootstrap/

# Run linter
lint:
	golangci-lint run

# Clean build artifacts
clean:
	rm -rf bin/

# Development: run locally
dev: build
	./bin/$(BINARY_NAME)

# Generate version info
version:
	@echo '{"version": "$(shell git describe --tags --always --dirty)", "buildDate": "$(shell date -u +%Y-%m-%dT%H:%M:%SZ)"}' > version.json

# Install dependencies
deps:
	$(GO) mod download
