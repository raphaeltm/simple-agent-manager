import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { LEGACY_CI_DIRECT_SECRETS } from './installer-engine-ci';

interface Step {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  uses?: string;
}
interface Workflow {
  on: Record<string, { inputs?: Record<string, { type?: string; default?: unknown }> }>;
  jobs: Record<
    string,
    {
      if?: string;
      with?: Record<string, unknown>;
      outputs?: Record<string, string>;
      steps?: Step[];
    }
  >;
}
const load = (file: string) => parse(readFileSync(`.github/workflows/${file}`, 'utf8')) as Workflow;
const reusable = load('deploy-reusable.yml');
const steps = reusable.jobs.deploy?.steps ?? [];
const boundary = steps.findIndex(
  (step) => step.name === 'Create Pulumi State Bucket (if not exists)'
);
function active(step: Step, shared: boolean, dry: boolean, environment = 'staging'): boolean {
  let expression = (step.if ?? 'true').replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  expression = expression
    .replace(/inputs\.use_shared_engine/g, String(shared))
    .replace(/inputs\.dry_run/g, String(dry))
    .replace(/inputs\.environment/g, `'${environment}'`)
    .replace(/steps\.first_deploy\.outputs\.is_first/g, "'true'")
    .replace(/steps\.first_deploy\.outputs\.needs_tail_sync/g, "'true'")
    .replace(/always\(\)/g, 'true');
  if (/[^\w\s'!&|=().-]/.test(expression)) throw new Error('Unexpected workflow route expression');
  // Evaluate trusted repository workflow boolean conditions, never user input.
  return Boolean(new Function(`return (${expression});`)());
}

describe('shared deployment workflow routing', () => {
  it('requires explicit opt-in and leaves production callers on the legacy default', () => {
    expect(reusable.on.workflow_call?.inputs?.use_shared_engine).toMatchObject({
      type: 'boolean',
      default: false,
    });
    const staging = load('deploy-staging.yml');
    expect(staging.on.workflow_dispatch?.inputs?.use_shared_engine).toMatchObject({
      type: 'boolean',
      default: false,
    });
    expect(staging.jobs.deploy?.with?.use_shared_engine).toBe(
      '${{ inputs.use_shared_engine || false }}'
    );
    const production = load('deploy.yml');
    expect(production.on.workflow_dispatch?.inputs).not.toHaveProperty('use_shared_engine');
    expect(production.jobs.deploy?.with).not.toHaveProperty('use_shared_engine');
  });
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('routes exactly one mutation implementation (shared=%s, preview=%s)', (shared, dry) => {
    expect(boundary).toBeGreaterThan(0);
    const engine = steps.find((step) => step.id === 'shared_engine');
    expect(engine).toBeDefined();
    expect(active(engine ?? {}, shared, dry)).toBe(shared);
    // Rollout inspection is read-only and intentionally shared by both deploy paths.
    const legacy = steps
      .slice(boundary)
      .filter((step) => step.name !== 'Wait for container rollout completion');
    expect(legacy.length).toBeGreaterThan(20);
    for (const step of legacy) {
      expect(step.if).toContain('!inputs.use_shared_engine');
      if (shared) expect(active(step, shared, dry)).toBe(false);
    }
    if (!shared) {
      expect(active(legacy.find((step) => step.name === 'Pulumi Up') ?? {}, shared, dry)).toBe(
        !dry
      );
      expect(active(legacy.find((step) => step.name === 'Pulumi Preview') ?? {}, shared, dry)).toBe(
        dry
      );
    }
    const gate = steps.find(
      (step) => step.name === 'Verify installation engine orchestration contract'
    );
    // Only the opt-in shared-engine path depends on the engine; CI covers it otherwise.
    expect(active(gate ?? {}, shared, dry)).toBe(shared);
    expect(gate?.run).toContain('installer-engine.vitest.config.ts');
  });
  it.each([false, true])('waits for rollouts on both deployment paths (shared=%s)', (shared) => {
    const snapshot = steps.find((step) => step.name === 'Snapshot container rollout identities');
    const wait = steps.find((step) => step.name === 'Wait for container rollout completion');
    expect(snapshot).toBeDefined();
    expect(wait).toBeDefined();
    expect(active(snapshot ?? {}, shared, false)).toBe(true);
    expect(active(wait ?? {}, shared, false)).toBe(true);
    expect(active(snapshot ?? {}, shared, true)).toBe(false);
    expect(active(wait ?? {}, shared, true)).toBe(false);
    expect(steps.indexOf(snapshot ?? {})).toBeLessThan(
      steps.findIndex((step) => step.id === 'shared_engine')
    );
    expect(steps.indexOf(wait ?? {})).toBeGreaterThan(
      steps.findIndex((step) => step.name === 'Deploy API Worker')
    );
    expect(wait?.run).toContain('wait-container-rollout.ts wait');
    expect(snapshot?.run).toContain('wait-container-rollout.ts snapshot');
    expect(wait?.env?.CONTAINER_ROLLOUT_TIMEOUT_MS).toBe(
      '${{ vars.CONTAINER_ROLLOUT_TIMEOUT_MS }}'
    );
    expect(wait?.env?.CONTAINER_ROLLOUT_POLL_INTERVAL_MS).toBe(
      '${{ vars.CONTAINER_ROLLOUT_POLL_INTERVAL_MS }}'
    );
  });
  it('verifies the deployed commit after every deploy, and runs Health Check everywhere but production', () => {
    const health = steps.find((step) => step.name === 'Health Check');
    const verify = steps.find((step) => step.name === 'Verify deployed commit');
    expect(health).toBeDefined();
    expect(verify).toBeDefined();
    for (const environment of ['staging', 'staging2']) {
      expect(active(health ?? {}, false, false, environment)).toBe(true);
      expect(active(verify ?? {}, false, false, environment)).toBe(true);
    }
    // Production's last check is the account-API one: a runner blocked by the zone's own
    // protections can never pass Health Check.
    expect(active(health ?? {}, false, false, 'production')).toBe(false);
    expect(active(verify ?? {}, false, false, 'production')).toBe(true);
    expect(steps.indexOf(verify ?? {})).toBeLessThan(steps.indexOf(health ?? {}));
    // Neither runs on a dry run or on the shared-engine path, which has its own readiness check.
    for (const step of [health, verify]) {
      expect(active(step ?? {}, false, true, 'production')).toBe(false);
      expect(active(step ?? {}, true, false, 'production')).toBe(false);
    }
    // After the last step that writes to the Worker (a secret write or an upload after the
    // check would leave a newer deployment than the one it read), and after the rollout wait.
    for (const name of [
      'Configure Worker Secrets',
      'Deploy API Worker',
      'Wait for container rollout completion',
    ]) {
      const index = steps.findIndex((step) => step.name === name);
      expect(index, name).toBeGreaterThan(-1);
      expect(steps.indexOf(verify ?? {}), name).toBeGreaterThan(index);
    }
    // Every upload labels the version the same way, so whichever ran last is recognised.
    const uploads = steps.filter((step) =>
      step.run?.includes('@simple-agent-manager/api exec wrangler deploy --env')
    );
    expect(uploads.length).toBeGreaterThanOrEqual(3);
    for (const upload of uploads) {
      expect(upload.run).toContain('--message "commit:$DEPLOY_COMMIT_SHA"');
      expect(upload.env?.DEPLOY_COMMIT_SHA).toBe(verify?.env?.DEPLOY_COMMIT_SHA);
      expect(steps.indexOf(upload)).toBeLessThan(steps.indexOf(verify ?? {}));
    }
    expect(verify?.run).toBe('pnpm tsx scripts/deploy/verify-deployment.ts');
    expect(verify?.env).toEqual({
      CLOUDFLARE_API_TOKEN: '${{ secrets.CF_API_TOKEN }}',
      CLOUDFLARE_ACCOUNT_ID: '${{ secrets.CF_ACCOUNT_ID }}',
      API_WORKER_NAME: '${{ steps.deploy_resources.outputs.api_worker }}',
      // The same value the deploy step labels the Worker version with.
      DEPLOY_COMMIT_SHA: '${{ steps.deploy-sha.outputs.value }}',
      API_URL: '${{ steps.deploy_resources.outputs.api_url }}',
      DEPLOY_VERIFY_TIMEOUT_MS: '${{ vars.DEPLOY_VERIFY_TIMEOUT_MS }}',
      DEPLOY_VERIFY_POLL_INTERVAL_MS: '${{ vars.DEPLOY_VERIFY_POLL_INTERVAL_MS }}',
      DEPLOY_HEALTH_ATTEMPTS: '${{ vars.DEPLOY_HEALTH_ATTEMPTS }}',
      DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: '${{ vars.DEPLOY_HEALTH_REQUEST_TIMEOUT_MS }}',
    });
    const publish = steps.find((step) => step.name === 'Deploy API Worker');
    expect(publish?.run).toContain('--message "commit:$DEPLOY_COMMIT_SHA"');
    expect(publish?.env?.DEPLOY_COMMIT_SHA).toBe(verify?.env?.DEPLOY_COMMIT_SHA);
  });
  it('retains output contracts and sends existing secrets only through private environment', () => {
    expect(reusable.jobs.deploy?.outputs?.api_url).toBe(
      '${{ steps.shared_engine.outputs.api_url || steps.output.outputs.api_url }}'
    );
    expect(reusable.jobs.deploy?.outputs?.app_url).toBe(
      '${{ steps.shared_engine.outputs.app_url || steps.output.outputs.app_url }}'
    );
    const engine = steps.find((step) => step.id === 'shared_engine');
    const privateJson = engine?.env?.SAM_CI_SECRETS_JSON ?? '';
    expect(privateJson).not.toContain('toJSON(secrets)');
    const manifest = readFileSync('scripts/deploy/installer-engine-ci-env.json', 'utf8');
    // A secondary-only value (`secondary == 'true' && ... || ''`) is never evaluated by the
    // engine, which refuses secondary installations, so its secret is not in the bundle.
    const secondaryOnly =
      /"\$\{\{ steps\.deploy_resources\.outputs\.secondary == 'true' && [^"]* \|\| '' \}\}"/g;
    const required = [
      ...new Set(
        [...manifest.replace(secondaryOnly, '""').matchAll(/secrets\.([A-Z_0-9]+)/g)].map(
          (match) => match[1]
        )
      ),
    ].sort();
    const supplied = [...privateJson.matchAll(/toJSON\(secrets\.([A-Z_0-9]+) \|\| ''\)/g)]
      .map((match) => match[1])
      .sort();
    expect(supplied).toEqual([...new Set([...required, ...LEGACY_CI_DIRECT_SECRETS])].sort());
    expect(
      JSON.parse(
        privateJson.replace(
          /\$\{\{ toJSON\(secrets\.[A-Z_0-9]+ \|\| ''\) \}\}/g,
          JSON.stringify('quote"\nsecret')
        )
      )
    ).toHaveProperty('CF_API_TOKEN', 'quote"\nsecret');
    expect(engine?.run).toContain('installer-engine-ci-cli.ts');
    expect(engine?.run).not.toContain('SAM_CI_SECRETS_JSON');
    expect(engine?.run).not.toMatch(/echo.*secrets|upload-artifact/);
    expect(engine?.env?.SAM_CI_SOURCE_COMMIT).toBe('${{ steps.deploy-sha.outputs.value }}');
    expect(
      active(steps.find((step) => step.name === 'Setup Go for Shared Engine') ?? {}, true, false)
    ).toBe(true);
    expect(
      active(steps.find((step) => step.name === 'Setup Go for Shared Engine') ?? {}, true, true)
    ).toBe(false);
  });
  it('preserves manual fork self-hosting and existing automatic production trust checks', () => {
    const staging = load('deploy-staging.yml');
    expect(Object.keys(staging.on)).toEqual(['workflow_dispatch']);
    expect(String(staging.jobs.deploy?.if)).not.toContain('github.repository');
    const production = load('deploy.yml');
    const automatic = production.jobs['validate-automatic-dispatch'];
    expect(automatic?.if).toContain(
      'github.event.workflow_run.head_repository.full_name == github.repository'
    );
    expect(automatic?.if).toContain("github.event.workflow_run.event == 'push'");
    expect(automatic?.if).toContain("github.event.workflow_run.head_branch == 'main'");
  });
});
