import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const patchedGoToolchain = 'go1.26.12';
const goVersion = patchedGoToolchain.replace(/^go/, '');

function readRepoFile(path: string): string {
  return readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
}

function expectGoModDirectives(
  path: string,
  languageDirective: string,
  toolchainDirective: string | null = patchedGoToolchain
): void {
  const content = readRepoFile(path);

  expect(content).toContain(`go ${languageDirective}\n`);
  if (toolchainDirective === null) {
    expect(content).not.toMatch(/^toolchain /m);
  } else {
    expect(content).toContain(`toolchain ${toolchainDirective}\n`);
  }
}

function expectWorkflowUsesPinnedGo(path: string): void {
  const content = readRepoFile(path);

  expect(content).toContain(`GO_VERSION: '${goVersion}'`);
  expect(content).not.toMatch(/go-version:\s*['"]?1\.2[45](?:['"])?/);
  expect(content).toContain(`go-version: \${{ env.GO_VERSION }}`);
  expect(content).toContain(
    `go version | grep -E '^go version ${patchedGoToolchain.replaceAll('.', '\\.')} '`
  );
}

describe('Go toolchain floor', () => {
  it('pins patched toolchains alongside each module source language minimum', () => {
    // compose-go requires the selected compiler as the module minimum; a matching
    // toolchain directive is redundant and removed by go mod tidy.
    expectGoModDirectives('packages/vm-agent/go.mod', goVersion, null);
    expectGoModDirectives('packages/cli/go.mod', '1.24.0');
    expectGoModDirectives('scripts/quality/govulncheck-tool/go.mod', '1.25.0');
    expectGoModDirectives('scripts/quality/go-optional-fields/go.mod', '1.25.0');
    expectGoModDirectives('deploy/selfhost/sam-dns/go.mod', goVersion, null);
    expectGoModDirectives('deploy/selfhost/sam-mx/go.mod', goVersion, null);
  });

  it('uses and asserts the same patched Go release in CI and release workflows', () => {
    expectWorkflowUsesPinnedGo('.github/workflows/ci.yml');
    expectWorkflowUsesPinnedGo('.github/workflows/e2e-smoke.yml');
    expectWorkflowUsesPinnedGo('.github/workflows/deploy-reusable.yml');
    expectWorkflowUsesPinnedGo('.github/workflows/selfhost-email-tests.yml');
    const installer = readRepoFile('.github/workflows/installer-artifacts.yml');
    expect(installer).toContain(`GO_TOOLCHAIN_VERSION: '${goVersion}'`);
    expect(installer).toContain('go-version: ${{ env.GO_TOOLCHAIN_VERSION }}');
  });

  it('pins immutable compiler images and the checksum-verified installer archive', () => {
    // Official golang:1.26.12-alpine3.24 index; retain the existing builder OS.
    const alpine = 'sha256:f473c015711368d851c672cbbffac9492ca04923772cac4ca142e41a1c18f183';
    for (const service of ['sam-dns', 'sam-mx']) {
      const dockerfile = readRepoFile(`deploy/selfhost/${service}/Dockerfile`);
      expect(dockerfile).toMatch(
        new RegExp(
          `^FROM golang(?::${goVersion.replaceAll('.', '\\.')}-alpine3\\.24)?@${alpine} AS build$`,
          'm'
        )
      );
    }
    expect(readRepoFile('scripts/selfhost/vm-agent-artifacts.ts')).toContain(
      `golang:${goVersion}-bookworm@sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff`
    );
    const bootstrap = readRepoFile('scripts/deploy/installer-builder-bootstrap.sh');
    expect(bootstrap).toContain(
      'fetch_pinned /sam/go.tar.gz 625e6b3f7170876645a980a9c5813c1bba8b3182ba2d06f002b8dcbb599b9f1f'
    );
    expect(bootstrap).toContain(`https://go.dev/dl/go${goVersion}.linux-amd64.tar.gz`);
    expect(bootstrap).not.toContain('go1.26.11');
  });

  it('keeps developer tooling and public guidance aligned with the patched floor', () => {
    expect(readRepoFile('.devcontainer/devcontainer.json')).toContain(`"version": "${goVersion}"`);

    expect(readRepoFile('apps/www/src/content/docs/docs/guides/local-development.md')).toContain(
      `Go ${goVersion}+ is needed if you're working on the VM Agent (\`packages/vm-agent/\`) or CLI (\`packages/cli/\`).`
    );
    expect(readRepoFile('CLAUDE.md')).toContain(`Go ${goVersion}+ (VM Agent + CLI toolchain)`);
    expect(readRepoFile('AGENTS.md')).toContain(`Go ${goVersion}+ (VM Agent + CLI toolchain)`);
  });
});
