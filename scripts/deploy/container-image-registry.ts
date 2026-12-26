/**
 * Process and network boundary of `container-image-reuse.ts`: Docker and
 * Wrangler commands, registry credentials, and fingerprint I/O. Decision logic
 * lives in `container-image-reuse.ts` and is tested without these.
 */
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { type FingerprintIo, jsonObject } from './container-image-fingerprints';

/** Flags Wrangler 4.x passes to `docker build`; part of the key. */
export const BUILD_FLAGS = ['--platform', 'linux/amd64', '--provenance=false'] as const;

export const REGISTRY = 'registry.cloudflare.com';

export interface ContainerTarget {
  className: string;
  /** Dockerfile path relative to the build context. */
  dockerfile: string;
  /** Registry repository Wrangler deploys this class from. */
  repository: string;
}

/** A file compiled from this repository that a Dockerfile only copies into the image. */
export interface CompiledFile {
  /** Path relative to the build context. */
  source: string;
  /** Absolute path in the image. */
  destination: string;
  mode: number;
}

/** A failed `docker build`. Wrangler's build of the same Dockerfile would fail too. */
export class ImageBuildError extends Error {}

export interface RegistryIo {
  /** Whether `<repository>@<digest>` exists. Throws on doubt. */
  has(repository: string, digest: string): Promise<boolean>;
  /**
   * Build the Dockerfile, push it as `<repository>:<tag>`, return the pushed digest. `fresh`
   * ignores Docker's layer cache, which on a retry would give the digest of the last attempt.
   */
  buildAndPush(
    target: ContainerTarget,
    repository: string,
    tag: string,
    fresh?: boolean
  ): Promise<string>;
  /**
   * Put `files` in one new layer on `<repository>@<base>`, push it as `<repository>:<tag>`,
   * return the pushed digest. Runs no Dockerfile and downloads no base layer.
   */
  appendFiles(
    repository: string,
    base: string,
    tag: string,
    files: readonly CompiledFile[]
  ): Promise<string>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SECRET_NAME = /TOKEN|SECRET|KEY|PASSPHRASE|PASSWORD|NONCE|CREDENTIAL/i;

/** The deploy's environment without its credentials, except the ones `keep` names. */
function withoutSecrets(keep: string[] = []): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => keep.includes(name) || !SECRET_NAME.test(name))
  );
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function runProcess(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    input?: string;
    env?: NodeJS.ProcessEnv;
    echo?: boolean;
    /** Run with a minimal environment (registry resolvers can execute upstream code). */
    isolated?: boolean;
    /** Deploy credentials the command needs; it sees no others. */
    secrets?: string[];
  } = {}
): Promise<RunResult> {
  const base = options.isolated
    ? Object.fromEntries(
        ['PATH', 'HOME', 'TMPDIR', 'LANG']
          .filter((name) => process.env[name] !== undefined)
          .map((name) => [name, process.env[name]])
      )
    : withoutSecrets(options.secrets);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...base, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (options.echo) process.stderr.write(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (options.echo) process.stderr.write(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
    // A command may exit without reading its input (EPIPE); its exit code decides, not the write.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
}

export async function runChecked(
  command: string,
  args: string[],
  options: Parameters<typeof runProcess>[2] = {}
): Promise<string> {
  const result = await runProcess(command, args, options);
  if (result.code !== 0)
    throw new Error(
      `${command} ${args[0] ?? ''} exited ${result.code}: ${result.stderr.trim().slice(-400)}`
    );
  return result.stdout;
}

export function positiveInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER
): number {
  const raw = env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > max)
    throw new Error(`${name} must be a positive integer no greater than ${max}`);
  return value;
}

export function fetchIo(timeoutMs: number): FingerprintIo {
  return {
    async fetchBytes(url) {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'follow',
      });
      if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
    run: (command, args, options) => runChecked(command, args, { ...options, isolated: true }),
  };
}

export function dockerRegistry(input: {
  root: string;
  contextDir: string;
  credentialMinutes: number;
}): RegistryIo & { dispose(): void } {
  const configDir = mkdtempSync(join(tmpdir(), 'sam-registry-'));
  // A fresh short-lived credential per use: a build can outlast one. Lookups get
  // pull-only credentials; only the push after a build may write.
  const login = async (permissions: ('--push' | '--pull')[]) => {
    const output = await runChecked(
      'pnpm',
      [
        '--filter',
        '@simple-agent-manager/api',
        'exec',
        'wrangler',
        'containers',
        'registries',
        'credentials',
        REGISTRY,
        ...permissions,
        '--json',
        '--expiration-minutes',
        String(input.credentialMinutes),
      ],
      { cwd: input.root, secrets: ['CLOUDFLARE_API_TOKEN'] }
    ).catch(() => {
      // The output may contain the password; never echo it.
      throw new Error('Could not obtain registry credentials');
    });
    const parsed = jsonObject(output.slice(output.indexOf('{')), 'registry credentials');
    if (typeof parsed.password !== 'string' || !parsed.password)
      throw new Error('Registry credentials missing');
    const username =
      typeof parsed.username === 'string' && parsed.username ? parsed.username : 'v1';
    const auth = Buffer.from(`${username}:${parsed.password}`).toString('base64');
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({ auths: { [REGISTRY]: { auth } } }),
      {
        mode: 0o600,
      }
    );
    return { DOCKER_CONFIG: configDir };
  };
  return {
    async has(repository, digest) {
      const env = await login(['--pull']);
      const result = await runProcess(
        'docker',
        ['manifest', 'inspect', '-v', `${repository}@${digest}`],
        { env }
      );
      if (result.code !== 0) {
        if (/no such manifest|manifest unknown|name unknown|not found/i.test(result.stderr))
          return false;
        throw new Error(
          `docker manifest inspect exited ${result.code}: ${result.stderr.trim().slice(-300)}`
        );
      }
      const descriptor = jsonObject(result.stdout, 'registry manifest').Descriptor;
      if (
        !descriptor ||
        typeof descriptor !== 'object' ||
        (descriptor as Record<string, unknown>).digest !== digest
      )
        throw new Error('Registry returned another image');
      return true;
    },
    async buildAndPush(target, repository, tag, fresh) {
      const image = `${repository}:${tag}`;
      try {
        await runChecked(
          'docker',
          [
            'build',
            '--load',
            '-t',
            image,
            ...BUILD_FLAGS,
            ...(fresh ? ['--no-cache'] : []),
            // The installation builder's Docker has no bridge network. Wrangler reads the same
            // variable for its own builds (installer-builder-bootstrap.sh).
            ...(process.env.WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST ? ['--network', 'host'] : []),
            '-f',
            join(input.contextDir, target.dockerfile),
            input.contextDir,
          ],
          { echo: true }
        );
      } catch (error) {
        throw new ImageBuildError(message(error));
      }
      const env = await login(['--push', '--pull']);
      await runChecked('docker', ['push', image], { env, echo: true });
      const digests = JSON.parse(
        await runChecked('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', image])
      ) as unknown;
      const digest = Array.isArray(digests)
        ? digests
            .filter((value): value is string => typeof value === 'string')
            .find((value) => value.startsWith(`${repository}@`))
            ?.split('@')[1]
        : undefined;
      if (!digest) throw new Error(`No pushed digest for ${image}`);
      return digest;
    },
    async appendFiles(repository, base, tag, files) {
      const stage = mkdtempSync(join(tmpdir(), 'sam-layer-'));
      try {
        for (const file of files) {
          const staged = join(stage, 'root', file.destination);
          mkdirSync(dirname(staged), { recursive: true });
          copyFileSync(join(input.contextDir, file.source), staged);
          chmodSync(staged, file.mode);
        }
        const layer = join(stage, 'layer.tar.gz');
        // Files only, no directory entries: the image's directories keep their owner and mode.
        await runChecked('tar', [
          '--owner=0',
          '--group=0',
          '--numeric-owner',
          '--mtime=@0',
          '-C',
          join(stage, 'root'),
          '-czf',
          layer,
          ...files.map((file) => file.destination.replace(/^\//, '')),
        ]);
        const env = await login(['--push', '--pull']);
        const image = `${repository}:${tag}`;
        const pushed = await runChecked(
          'crane',
          ['append', '--base', `${repository}@${base}`, '--new_layer', layer, '--new_tag', image],
          { env }
        );
        // crane prints the digest of the image it assembled. Reading the tag back instead would
        // trust whoever wrote that tag last.
        const digest = pushed.trim().split('\n').at(-1)?.split(`${repository}@`)[1];
        if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest))
          throw new Error(`No pushed digest for ${image}`);
        return digest;
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    },
    dispose: () => rmSync(configDir, { recursive: true, force: true }),
  };
}
