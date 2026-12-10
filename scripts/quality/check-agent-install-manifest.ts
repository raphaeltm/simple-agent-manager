import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Spec {
  agentType: string;
  method: 'npm' | 'uv-tool' | 'github-release' | 'binary-archive';
  package: string;
  version: string;
  bin: string;
  python?: string;
  extraPackages?: string[];
  npmCompanion?: { package: string; version: string };
  postInstallHook?: 'amp-sdk-patch';
  repository?: string;
  assets?: Record<string, string>;
}
const root = process.cwd();
const manifestPath = join(root, 'packages/shared/src/agent-install-manifest.json');
const parsedManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
if (!Array.isArray(parsedManifest)) {
  throw new Error(`agent-install-manifest.json must be a JSON array (${manifestPath})`);
}
const specs = parsedManifest as Spec[];
const goSource = readFileSync(join(root, 'packages/vm-agent/internal/acp/gateway.go'), 'utf8');
const dockerfile = readFileSync(join(root, 'apps/api/Dockerfile.vm-agent-container'), 'utf8');
const catalog = readFileSync(join(root, 'packages/shared/src/agents.ts'), 'utf8');
// apps/api/Dockerfile.sandbox pins a smaller CLI subset (claude-code + codex, no
// ACP wrappers); its manifest alignment is enforced separately by
// apps/api/tests/unit/cf-container-runtime-contract.test.ts.
// A pin must be followed by a non-version character so e.g. pkg@1.18.27 cannot
// be satisfied by a stale pkg@1.18.270 (substring false-positive).
const containsPin = (source: string, pin: string): boolean => {
  const escapedPin = pin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escapedPin}(?![0-9A-Za-z.+-])`).test(source);
};
const safePackage = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/;
const safeVersion = /^[0-9][0-9A-Za-z.+-]*$/;
const ids = new Set<string>();
for (const spec of specs) {
  if (
    ids.has(spec.agentType) ||
    !safePackage.test(spec.package) ||
    !safeVersion.test(spec.version) ||
    !/^[a-z0-9._-]+$/.test(spec.bin)
  )
    throw new Error(`Invalid install manifest entry: ${spec.agentType}`);
  ids.add(spec.agentType);
  if (spec.method === 'github-release') {
    const installer = readFileSync(
      join(root, 'packages/vm-agent/internal/acp/opencode_install.sh'),
      'utf8'
    );
    const goInstaller = readFileSync(
      join(root, 'packages/vm-agent/internal/acp/opencode_install.go'),
      'utf8'
    );
    const makefile = readFileSync(join(root, 'packages/vm-agent/Makefile'), 'utf8');
    if (
      spec.agentType !== 'opencode' ||
      spec.repository !== 'raphaeltm/simple-agent-manager' ||
      !installer.includes(`version=${spec.version}\n`) ||
      !installer.includes(
        'https://github.com/raphaeltm/simple-agent-manager/releases/download/opencode-v$version/opencode-$target.tar.gz'
      ) ||
      !goInstaller.includes(`const opencodeVersion = "${spec.version}"`) ||
      !goInstaller.includes('//go:embed opencode_install.sh') ||
      !goSource.includes('installCmd:    opencodeInstallScript') ||
      !dockerfile.includes('sh /tmp/install-opencode.sh;') ||
      !dockerfile.includes(
        'COPY container-artifacts/install-opencode.sh /tmp/install-opencode.sh'
      ) ||
      !makefile.includes(
        'cp internal/acp/opencode_install.sh $(CONTAINER_ARTIFACT_DIR)/install-opencode.sh'
      )
    )
      throw new Error('OpenCode release installer is not synchronized across VM and Instant');
    for (const target of [
      'linux-x64-baseline',
      'linux-x64-baseline-musl',
      'linux-arm64',
      'linux-arm64-musl',
    ]) {
      const digest = spec.assets?.[target];
      if (
        !digest ||
        !/^[a-f0-9]{64}$/.test(digest) ||
        !installer.includes(`${target}) digest=${digest} ;;`)
      )
        throw new Error(`OpenCode release digest missing or stale: ${target}`);
    }
    if (dockerfile.includes('opencode-ai@'))
      throw new Error('Instant still installs OpenCode v1 via npm');
    continue;
  }
  if (spec.method === 'binary-archive') {
    // Antigravity unpacks to about 1 GB, so the Instant image does not bake it in;
    // both runtimes install it on first use with the same embedded script.
    const installer = readFileSync(
      join(root, 'packages/vm-agent/internal/acp/antigravity_install.sh'),
      'utf8'
    );
    const goInstaller = readFileSync(
      join(root, 'packages/vm-agent/internal/acp/antigravity.go'),
      'utf8'
    );
    if (
      spec.agentType !== 'google-antigravity' ||
      !installer.includes(`version=${spec.version}\n`) ||
      !goInstaller.includes(`const antigravityVersion = "${spec.version}"`) ||
      !goInstaller.includes('//go:embed antigravity_install.sh') ||
      !goSource.includes('installCmd:    antigravityInstallScript') ||
      !catalog.includes(`id: '${spec.agentType}'`) ||
      !/apt-get install[^;]*\bunzip\b/.test(dockerfile)
    )
      throw new Error('Antigravity release installer is not synchronized across VM and Instant');
    for (const target of ['linux-x86_64', 'linux-arm64']) {
      const digest = spec.assets?.[target];
      if (
        !digest ||
        !/^[a-f0-9]{64}$/.test(digest) ||
        !installer.includes(`asset=${target}\n    digest=${digest}\n`)
      )
        throw new Error(`Antigravity release digest missing or stale: ${target}`);
    }
    continue;
  }
  const pin = `${spec.package}${spec.method === 'npm' ? '@' : '=='}${spec.version}`;
  if (!containsPin(goSource, pin)) throw new Error(`Go installer is missing ${pin}`);
  if (!containsPin(dockerfile, pin)) throw new Error(`cf-container image is missing ${pin}`);
  if (!catalog.includes(`id: '${spec.agentType}'`))
    throw new Error(`Agent catalog is missing ${spec.agentType}`);
  if (spec.npmCompanion) {
    const companion = `${spec.npmCompanion.package}@${spec.npmCompanion.version}`;
    if (!containsPin(goSource, companion) || !containsPin(dockerfile, companion))
      throw new Error(`Runtime outputs are missing ${companion}`);
  }
  if (spec.agentType === 'claude-code') {
    // Both runtimes patch the stock adapter to steer at priority "next" with one script.
    const patch = readFileSync(
      join(root, 'packages/vm-agent/internal/acp/claude_acp_patch.sh'),
      'utf8'
    );
    const goPatch = readFileSync(
      join(root, 'packages/vm-agent/internal/acp/claude_acp_patch.go'),
      'utf8'
    );
    const makefile = readFileSync(join(root, 'packages/vm-agent/Makefile'), 'utf8');
    if (
      !patch.includes(`"version": "${spec.version}",`) ||
      !goPatch.includes(`const claudeACPSteerSafeVersion = "${spec.version}-sam-`) ||
      !goPatch.includes('//go:embed claude_acp_patch.sh') ||
      !goSource.includes('claudeACPPatchScript') ||
      !/claude-agent-acp@[^;]*;\s*\\\n\s*sh \/tmp\/patch-claude-acp\.sh;/.test(dockerfile) ||
      !dockerfile.includes(
        'COPY container-artifacts/patch-claude-acp.sh /tmp/patch-claude-acp.sh'
      ) ||
      !makefile.includes(
        'cp internal/acp/claude_acp_patch.sh $(CONTAINER_ARTIFACT_DIR)/patch-claude-acp.sh'
      )
    )
      throw new Error('Claude ACP steering patch is not synchronized across VM and Instant');
  }
}
const catalogIds = [...catalog.matchAll(/\bid: '([^']+)'/g)].map((m) => m[1]);
if (catalogIds.some((id) => !ids.has(id)))
  throw new Error('Agent catalog and install manifest IDs differ');
console.log(`Agent install manifest is valid and synchronized (${specs.length} agents).`);
