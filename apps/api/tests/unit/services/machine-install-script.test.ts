import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildMachineInstallScript } from '../../../src/services/machine-install-script';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** Runs the real script with a pretend system: `curl` hands out an agent that prints its arguments. */
function run(
  system: string,
  processor: string,
  programs: string[] = [],
  { appleSilicon = false, release = 'rel-1' as string | null, code = 'SAM_JOIN_CODE=samreg_x' } = {}
) {
  const bin = mkdtempSync(join(tmpdir(), 'machine-install-'));
  dirs.push(bin);
  const program = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  program('id', 'echo 0');
  program('uname', `[ "$1" = -s ] && echo ${system} || echo ${processor}`);
  program('sysctl', `echo ${appleSilicon ? 1 : 0}`);
  program(
    'curl',
    `echo "download $2"\nprintf '#!/bin/sh\\necho "agent $* code=$SAM_JOIN_CODE"\\n' > "$4"`
  );
  for (const name of ['mktemp', 'chmod', 'rm', 'cat']) program(name, `exec /bin/${name} "$@"`);
  for (const name of programs) program(name, 'exit 0');
  const result = spawnSync('/bin/sh', [], {
    input: `${code}\n${buildMachineInstallScript('https://api.example.com', release)}`,
    env: { PATH: bin },
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

describe('the add-a-machine script', () => {
  it.each([
    ['Linux', 'x86_64', ['docker'], 'os=linux&arch=amd64'],
    ['Linux', 'aarch64', ['docker'], 'os=linux&arch=arm64'],
    ['Darwin', 'arm64', [], 'os=darwin&arch=arm64'],
    ['Darwin', 'x86_64', [], 'os=darwin&arch=arm64'], // a terminal that runs in Rosetta
  ])('starts the agent for %s on %s', (system, processor, programs, query) => {
    const { status, output } = run(system, processor, programs, { appleSilicon: true });
    expect(output).toContain(
      `download https://api.example.com/api/agent/download?${query}&release=rel-1`
    );
    expect(output).toContain('agent machine install --url https://api.example.com code=samreg_x');
    expect(status).toBe(0);
  });

  it.each([
    ['Linux', 'x86_64', 'Docker is needed'],
    ['Darwin', 'x86_64', 'only Macs with Apple silicon'],
    ['Linux', 'riscv64', 'this processor is not supported'],
    ['FreeBSD', 'amd64', 'only Linux machines and Macs'],
  ])('refuses %s on %s before it downloads anything', (system, processor, reason) => {
    const { status, output } = run(system, processor);
    expect(status).toBe(1);
    expect(output).toContain(reason);
    expect(output).not.toContain('download ');
  });

  it('refuses without a join code', () => {
    const { status, output } = run('Linux', 'x86_64', ['docker'], { code: '' });
    expect(status).toBe(1);
    expect(output).toContain('a join code is needed');
    expect(output).not.toContain('download ');
  });

  it('says so when the installation has no agent for Macs', () => {
    const mac = run('Darwin', 'arm64', [], { appleSilicon: true, release: null });
    expect(mac.status).toBe(1);
    expect(mac.output).toContain('this SAM installation has no agent for Macs');
    expect(mac.output).not.toContain('download ');
    expect(run('Linux', 'x86_64', ['docker'], { release: null }).output).toContain(
      'download https://api.example.com/api/agent/download?os=linux&arch=amd64\n'
    );
  });
});
