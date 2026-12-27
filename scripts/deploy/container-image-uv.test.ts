import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/** The real script; `curl` serves an installer that records the environment it was given. */
describe('install-uv.sh', () => {
  let work: string;
  const tool = (name: string, body: string) => {
    writeFileSync(join(work, 'bin', name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(work, 'bin', name), 0o755);
  };
  const run = () =>
    execFileSync('bash', [join(import.meta.dirname, 'install-uv.sh'), join(work, 'uv')], {
      encoding: 'utf8',
      env: {
        PATH: `${join(work, 'bin')}:${process.env.PATH}`,
        PULUMI_CONFIG_PASSPHRASE: 'private',
      },
    });
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'sam-uv-'));
    mkdirSync(join(work, 'bin'));
    tool(
      'curl',
      `while [ "$1" != -o ]; do shift; done; echo 'env > "${work}/ran"; exit "$(cat "${work}/exit")"' > "$2"`
    );
    writeFileSync(join(work, 'exit'), '0');
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it('pins the release the image installs', () => {
    const script = readFileSync(join(import.meta.dirname, 'install-uv.sh'), 'utf8');
    const dockerfile = readFileSync(
      join(import.meta.dirname, '../../apps/api/Dockerfile.vm-agent-container'),
      'utf8'
    );
    const [, version, sha256] =
      /astral\.sh\/uv\/([\d.]+)\/install\.sh[\s\S]*?echo "([a-f0-9]{64}) /.exec(dockerfile) ?? [];
    expect(version).toBeTruthy();
    expect(script).toContain(`\nversion=${version}\nsha256=${sha256}\n`);
  });

  it('never runs an installer with another checksum, and does not fail the deploy', () => {
    expect(run()).toContain('::warning::uv installer missing or changed');
    expect(existsSync(join(work, 'ran'))).toBe(false);
  });

  it('gives the pinned installer the directory and none of the deploy credentials', () => {
    tool('sha256sum', 'cat > /dev/null');
    expect(run()).toBe('');
    const seen = readFileSync(join(work, 'ran'), 'utf8');
    expect(seen).toContain(`UV_INSTALL_DIR=${join(work, 'uv')}`);
    expect(seen).not.toContain('PULUMI_CONFIG_PASSPHRASE');
  });

  it('does not fail the deploy when the installer fails', () => {
    tool('sha256sum', 'cat > /dev/null');
    writeFileSync(join(work, 'exit'), '3');
    expect(run()).toContain('::warning::uv install failed');
  });
});
