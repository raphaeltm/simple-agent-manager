import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import * as TOML from '@iarna/toml';
import { describe, expect, it } from 'vitest';

import type { WranglerToml } from '../deploy/types.js';
import {
  assertOperatorSecretsAllowed,
  buildCelldConfig,
  SELFHOST_VAR_OVERRIDES,
} from './celld-config.js';
import { SELFHOST_DURABLE_OBJECTS } from './selfhost-durable-objects.js';

const WRANGLER_TOML = resolve(import.meta.dirname, '../../apps/api/wrangler.toml');

/** celld 0.6.x's accepted top-level keys (celld docs, configuration reference). */
const CELLD_TOP_LEVEL_KEYS = new Set([
  'name',
  'main',
  'no_bundle',
  'compatibility_date',
  'compatibility_flags',
  'durable_objects',
  'migrations',
  'assets',
  'services',
  'triggers',
  'vars',
  'd1_databases',
  'kv_namespaces',
  'queues',
  'workflows',
  'r2_buckets',
  'worker_loaders',
  'containers',
  'define',
  'rules',
]);

function loadToml(): WranglerToml {
  return TOML.parse(readFileSync(WRANGLER_TOML, 'utf8')) as WranglerToml;
}

const options = { main: 'src/index.ts', baseDomain: 'sam.example.com' };

describe('buildCelldConfig against the real apps/api/wrangler.toml', () => {
  const source = loadToml();
  const plan = buildCelldConfig(source, { ...options, assetsDirectory: 'web' });
  const { config } = plan;

  it('emits only keys celld accepts', () => {
    for (const key of Object.keys(config)) expect(CELLD_TOP_LEVEL_KEYS.has(key)).toBe(true);
  });

  it('drops every Cloudflare-only key and reports why', () => {
    for (const key of [
      'port',
      'minify',
      'upload_source_maps',
      'limits',
      'alias',
      'artifacts',
      'analytics_engine_datasets',
      'ai',
      'containers',
    ]) {
      expect(config).not.toHaveProperty(key);
      expect(plan.report.some((line) => line.startsWith(`drop [${key}]`))).toBe(true);
    }
  });

  it('runs no container and enables the self-host git fallback', () => {
    expect(config).not.toHaveProperty('containers');
    // The self-host build registers the backend; Cloudflare keeps its own configuration.
    expect(config.vars.ARTIFACTS_ENABLED).toBe('true');
    expect(config.vars.HOSTED_GIT_BACKEND).toBe('durable-object');
  });

  it('folds every legacy new_classes create into new_sqlite_classes, keeping tag order', () => {
    const sourceMigrations = source.migrations as Array<{
      tag: string;
      new_classes?: string[];
      new_sqlite_classes?: string[];
    }>;
    expect(sourceMigrations.some((m) => m.new_classes?.length)).toBe(true);
    // Keep shared tags in order, then append the celld-only tag.
    expect(config.migrations.map((m) => m.tag)).toEqual([
      ...sourceMigrations.map((m) => m.tag),
      ...SELFHOST_DURABLE_OBJECTS.map((o) => o.migrationTag),
    ]);
    expect(config.migrations.map((m) => m.tag)).toContain('selfhost-hosted-git-v1');
    expect(config.migrations.map((m) => m.tag)).toContain('selfhost-box-upload-gate-v1');
    for (const migration of config.migrations) {
      expect(Object.keys(migration).sort()).toEqual(['new_sqlite_classes', 'tag']);
    }
    const created = config.migrations.flatMap((m) => m.new_sqlite_classes);
    const expected = sourceMigrations.flatMap((m) => [
      ...(m.new_sqlite_classes ?? []),
      ...(m.new_classes ?? []),
    ]);
    expect(new Set(created)).toEqual(
      new Set([...expected, ...SELFHOST_DURABLE_OBJECTS.map((o) => o.className)])
    );
  });

  it('adds only the self-host classes to the shared Durable Object bindings', () => {
    expect(config.durable_objects.bindings).toEqual([
      ...(source.durable_objects as { bindings: Array<{ name: string; class_name: string }> })
        .bindings,
      { name: 'HOSTED_GIT', class_name: 'HostedGitRepo' },
      { name: 'BOX_UPLOAD_GATE', class_name: 'BoxUploadGate' },
    ]);
  });

  it('keeps container DO bindings (the classes stay exported) but not their containers', () => {
    const classes = config.durable_objects.bindings.map((b) => b.class_name);
    expect(classes).toContain('SandboxDO');
    expect(classes).toContain('VmAgentContainer');
  });

  it('gives every R2 binding a distinct bucket and points R2_BUCKET_NAME at the R2 binding', () => {
    const names = config.r2_buckets.map((b) => b.bucket_name);
    expect(new Set(names).size).toBe(names.length);
    const r2 = config.r2_buckets.find((b) => b.binding === 'R2')!;
    expect(config.vars.R2_BUCKET_NAME).toBe(r2.bucket_name);
  });

  it('plans one flat migrations directory per database inside the project', () => {
    expect(config.d1_databases).toHaveLength(2);
    for (const db of config.d1_databases) {
      expect(db.migrations_dir.startsWith('d1-migrations/')).toBe(true);
      expect(db.migrations_dir.split('/')).not.toContain('..');
    }
    expect(plan.migrationDirs.map((d) => d.sourceDir)).toEqual([
      'src/db/migrations',
      'src/db/migrations/observability',
    ]);
    // Distinct dirs even though one source is nested inside the other.
    expect(new Set(config.d1_databases.map((d) => d.migrations_dir)).size).toBe(2);
  });

  it('keeps the cron triggers', () => {
    expect(config.triggers.crons).toEqual((source.triggers as { crons: string[] }).crons);
    expect(config.triggers.crons.length).toBeGreaterThan(0);
  });

  it('turns the Cloudflare-only switches off and sets BASE_DOMAIN', () => {
    for (const [key, value] of Object.entries(SELFHOST_VAR_OVERRIDES))
      expect(config.vars[key]).toBe(value);
    expect(config.vars.CF_CONTAINER_ENABLED).toBe('false');
    // wrangler.toml's AI Gateway id would build gateway URLs with no account id.
    expect((source.vars as Record<string, string>).AI_GATEWAY_ID).toBeTruthy();
    expect(config.vars.AI_GATEWAY_ID).toBe('');
    expect(config.vars.BASE_DOMAIN).toBe('sam.example.com');
    // Provider ownership labels need it (resolveEnvironmentLabel); Cloudflare sets it at sync.
    expect(config.vars.ENVIRONMENT).toBe('selfhost');
    // Ordinary tunables still flow through from wrangler.toml [vars].
    expect(config.vars.MAX_NODES_PER_USER).toBe(
      (source.vars as Record<string, string>).MAX_NODES_PER_USER
    );
  });

  it('leaves the AI features to admin settings instead of forcing them off', () => {
    // Titles use the admin's OpenAI-compatible endpoint (truncation without one), the gatewayless
    // AI proxy waits for `aiProxy.directUpstreamEnabled`, read-aloud for `speech.synthesis.*`.
    for (const key of ['TASK_TITLE_GENERATION_ENABLED', 'AI_PROXY_ENABLED', 'TTS_ENABLED'])
      expect(SELFHOST_VAR_OVERRIDES).not.toHaveProperty(key);
    expect(config.vars.TASK_TITLE_GENERATION_ENABLED).not.toBe('false');
    expect(config.vars.TTS_ENABLED).not.toBe('false');
    // The env kill switch passes through from wrangler.toml; it no longer turns the proxy off.
    expect(config.vars.AI_PROXY_ENABLED).toBe('true');
    // Clef runs on Workers AI only, so the classifier stays off.
    expect(config.vars.STALLED_TASK_CLASSIFIER_ENABLED).toBe('false');
  });

  it('serves the web build through ASSETS with SPA fallback, Worker first', () => {
    expect(config.assets).toEqual({
      directory: 'web',
      binding: 'ASSETS',
      not_found_handling: 'single-page-application',
      run_worker_first: true,
    });
    expect(config.main).toBe('src/index.ts');
  });

  it('does not mutate the parsed wrangler.toml', () => {
    expect(loadToml()).toEqual(source);
  });
});

describe('buildCelldConfig failure modes', () => {
  const base = (): WranglerToml => loadToml();

  it('fails loudly on a top-level key it has no rule for', () => {
    for (const key of [
      'routes',
      'tail_consumers',
      'observability',
      'env',
      'send_email',
      'workers_dev',
    ]) {
      const source = { ...base(), [key]: [] };
      expect(() => buildCelldConfig(source, options)).toThrow(
        new RegExp(`no self-host translation: ${key}`)
      );
    }
  });

  it('fails on a binding field it does not translate', () => {
    const source = base();
    (source.d1_databases as Array<Record<string, unknown>>)[0]!.preview_database_id = 'x';
    expect(() => buildCelldConfig(source, options)).toThrow(
      /d1_databases\[0\] has keys .*preview_database_id/
    );
  });

  it('accepts an empty legacy new_classes list', () => {
    const source = base();
    (source.migrations as unknown[]).push({
      tag: 'v999',
      new_classes: [],
      new_sqlite_classes: ['X'],
    });
    const plan = buildCelldConfig(source, options);
    expect(plan.config.migrations.find((m) => m.tag === 'v999')).toEqual({
      tag: 'v999',
      new_sqlite_classes: ['X'],
    });
  });

  it('fails on a Durable Object migration celld cannot apply', () => {
    const source = base();
    (source.migrations as unknown[]).push({
      tag: 'v999',
      renamed_classes: [{ from: 'A', to: 'B' }],
    });
    expect(() => buildCelldConfig(source, options)).toThrow(/migration v999 uses renamed_classes/);
  });

  it('refuses caller vars for keys the generator owns', () => {
    expect(() =>
      buildCelldConfig(base(), { ...options, vars: { BASE_DOMAIN: 'evil.example' } })
    ).toThrow(/vars.BASE_DOMAIN is generated/);
  });

  // Caller vars reach the Worker too; a window other than the activation record's 60 seconds
  // would fail every SAM tool call (migration 0288). secrets.env is checked separately below.
  it('refuses a SAM tools request window the activation record cannot hold', () => {
    expect(() =>
      buildCelldConfig(base(), { ...options, vars: { MCP_RATE_LIMIT_WINDOW_SECONDS: '120' } })
    ).toThrow(/MCP_RATE_LIMIT_WINDOW_SECONDS=120 differs from the 60-second window/);
    const sixty = buildCelldConfig(base(), {
      ...options,
      vars: { MCP_RATE_LIMIT_WINDOW_SECONDS: '60' },
    });
    expect(sixty.config.vars.MCP_RATE_LIMIT_WINDOW_SECONDS).toBe('60');
  });

  it('refuses a SAM tools request window in secrets.env the activation record cannot hold', () => {
    expect(() =>
      assertOperatorSecretsAllowed({ MCP_RATE_LIMIT_WINDOW_SECONDS: '30' }, '/etc/sam/secrets.env')
    ).toThrow(/secrets\.env: MCP_RATE_LIMIT_WINDOW_SECONDS=30 differs/);
    expect(() =>
      assertOperatorSecretsAllowed({ MCP_RATE_LIMIT_WINDOW_SECONDS: '60', OTHER: 'x' }, 'secrets.env')
    ).not.toThrow();
  });

  it('refuses an assets directory outside the project', () => {
    expect(() => buildCelldConfig(base(), { ...options, assetsDirectory: '../web' })).toThrow(
      /no \.\./
    );
  });

  it('omits assets when no web build is given', () => {
    expect(buildCelldConfig(base(), options).config).not.toHaveProperty('assets');
  });
});

describe('operator overrides', () => {
  it('refuses the vars the deployment generates in secrets.env', () => {
    for (const name of ['BASE_DOMAIN', 'R2_BUCKET_NAME', 'VM_AGENT_REQUIRED_VERSION']) {
      expect(() => assertOperatorSecretsAllowed({ [name]: 'x' }, 'secrets.env')).toThrow(
        new RegExp(`${name} is generated`)
      );
    }
  });

  it('still accepts ordinary switches (turning a self-host switch back on)', () => {
    expect(() =>
      assertOperatorSecretsAllowed({ TTS_ENABLED: 'true', CF_CONTAINER_ENABLED: 'true' }, 'x')
    ).not.toThrow();
  });
});
