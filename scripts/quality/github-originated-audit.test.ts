import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();
const fixture = {
  mode: 'github-originated',
  marker: 'github-trigger-audit-12345678-1234-1234-1234-123456789abc',
  repository: 'test/repo',
  repositoryId: 9876,
  installationId: 12345,
};
// Drive the actual CLI entry point. Every unexpected request (including the old
// signer, hook configuration, or a token sent to SAM) is a hard failure.
const mock = `
import assert from 'node:assert/strict';
const f = JSON.parse(process.env.GITHUB_TRIGGER_AUDIT_FIXTURE);
let posts=0, closes=0, listed=0, requests=0;
const issue = { number: 7, title: f.marker, body: 'Bounded staging webhook intake verification: '+f.marker,
 user: { login: process.env.TEST_VARIANT==='ownership'?'other-app[bot]':'test-app[bot]', type: 'Bot' }, html_url: 'https://github.com/test/repo/issues/7', state: f.operation === 'inspect' ? 'closed' : 'open' };
const json = (v) => new Response(JSON.stringify(v));
globalThis.fetch = async (url, opts) => {
 requests++; assert(opts.redirect==='error'); assert(opts.signal instanceof AbortSignal);
 assert(String(url).startsWith('https://api.github.com/'));
 assert(!opts.headers['x-sam-deploy-check']);
 const path=String(url).slice('https://api.github.com'.length), method=opts.method || 'GET';
 if(path==='/app' && process.env.TEST_VARIANT==='metadata') throw Error(process.env.GH_APP_PRIVATE_KEY+'TOKEN_PRIVATE_CANARY');
 if(path==='/app') return json({slug:'test-app',events:['issues'],permissions:{issues:f.operation==='inspect'?'read':'write'}});
 if(path==='/app/installations/'+f.installationId) return json({suspended_at:process.env.TEST_VARIANT==='suspended'?'now':null,permissions:{issues:'write'}});
 if(path==='/app/installations/'+f.installationId+'/access_tokens') {
  assert(method==='POST'); assert.deepEqual(JSON.parse(opts.body),{repository_ids:[9876],permissions:{issues:f.operation==='inspect'?'read':'write'}});
  return json({token:'TOKEN_PRIVATE_CANARY',permissions:process.env.TEST_VARIANT==='scope'?{issues:'write',contents:'write'}:{issues:f.operation==='inspect'?'read':'write',metadata:'read'}});
 }
 if(path==='/installation/repositories?per_page=100') {
  assert(opts.headers.Authorization==='Bearer TOKEN_PRIVATE_CANARY');
  return json({total_count:1,repositories:[{id:process.env.TEST_VARIANT==='repository'?9:9876,full_name:'test/repo'}]});
 }
 if(path==='/repos/test/repo') return json({id:9876,full_name:'test/repo',has_issues:true,archived:false});
 if(path==='/repos/test/repo/issues' && method==='POST') {
  posts++; assert(posts===1); assert(opts.headers.Authorization==='Bearer TOKEN_PRIVATE_CANARY');
  assert.deepEqual(JSON.parse(opts.body),{title:issue.title,body:issue.body});
  if(process.env.TEST_VARIANT==='ambiguous' || process.env.TEST_VARIANT==='missing' || process.env.TEST_VARIANT==='duplicate') throw Error('TOKEN_PRIVATE_CANARY');
  return json(issue);
 }
 if(path.startsWith('/repos/test/repo/issues?')) {
  listed++; assert(listed===1);
  return json(process.env.TEST_VARIANT==='missing'?[]:process.env.TEST_VARIANT==='duplicate'?[issue,{...issue,number:8,html_url:'https://github.com/test/repo/issues/8'}]:[issue]);
 }
 if(path==='/repos/test/repo/issues/7' && method==='PATCH') {
  closes++; assert(closes===1); assert.deepEqual(JSON.parse(opts.body),{state:'closed'});
  if(process.env.TEST_VARIANT==='close') throw Error('TOKEN_PRIVATE_CANARY');
  issue.state='closed'; return json(issue);
 }
 if(path==='/repos/test/repo/issues/7' && method==='GET') return json(issue);
 if(path==='/app/hook/deliveries?per_page=100' && process.env.TEST_VARIANT==='pending') return json([]);
 if(path==='/app/hook/deliveries?per_page=100') return json([{id:process.env.TEST_VARIANT==='int64'?9223372036854775807:88,guid:'12345678-1234-1234-1234-123456789abc',event:'issues',action:'opened',installation_id:process.env.TEST_VARIANT==='delivery-installation'?1:12345,repository_id:process.env.TEST_VARIANT==='delivery-repository'?9:9876,delivered_at:new Date().toISOString(),status_code:200}]);

 throw Error('UNEXPECTED_REQUEST '+path);
};
process.on('exit',()=>console.log(JSON.stringify({testHTTPCounts:{requests,posts,closes,listed}})));
`;
function run(variant = '', patch = {}, environment = 'staging') {
  const dir = mkdtempSync(join(tmpdir(), 'github-originated-audit-'));
  try {
    writeFileSync(join(dir, 'mock.mjs'), mock);
    try {
      return {
        status: 0,
        output: execFileSync(
          process.execPath,
          [
            '--import',
            join(dir, 'mock.mjs'),
            'scripts/e2e/github-trigger-staging.mjs',
            '--phase=send',
          ],
          {
            cwd: root,
            encoding: 'utf8',
            env: {
              ...process.env,
              SMOKE_TEST_API_URL:
                environment === 'production'
                  ? 'https://api.example.test'
                  : 'https://api.sammy.party',
              BASE_DOMAIN: 'example.test',
              GITHUB_TRIGGER_AUDIT_ENVIRONMENT: environment,
              GITHUB_TRIGGER_AUDIT_FIXTURE: JSON.stringify({ ...fixture, ...patch }),
              GITHUB_TRIGGER_AUDIT_OUTPUT: dir,
              GH_APP_ID: '123',
              GH_APP_PRIVATE_KEY: key,
              GH_WEBHOOK_SECRET: '',
              DEPLOY_CHECK_HEADER_VALUE: 'DEPLOY_PRIVATE_CANARY',
              TEST_VARIANT: variant,
            },
            stdio: 'pipe',
          }
        ),
      };
    } catch (error: any) {
      return { status: error.status, output: String(error.stdout) + String(error.stderr) };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
describe('real GitHub-originated staging audit CLI', () => {
  it('creates exactly one scoped real issue, confirms cleanup, and keeps intake acceptance pending until correlated', () => {
    const result = run();
    expect(result.status).toBe(0);
    expect(result.output).toContain('"closed":true');
    expect(result.output).toContain('"posts":1,"closes":1');
    expect(result.output).toContain('githubOriginatedDeliveryPending');
    expect(result.output).not.toMatch(/PRIVATE_CANARY|syntheticSignedDelivery|BEGIN RSA/);
  });
  it('reconciles an ambiguous create once without retrying and closes the uniquely owned issue', () => {
    const result = run('ambiguous');
    expect(result.status).toBe(0);
    expect(result.output).toContain('"closed":true');
  });
  it.each(['missing', 'duplicate', 'close', 'ownership'])(
    'fails visibly on unresolved cleanup: %s',
    (variant) => {
      const result = run(variant);
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('cleanupRequired');
      expect(result.output).not.toMatch(/PRIVATE_CANARY|BEGIN RSA/);
      expect(result.output).toContain('"posts":1');
    }
  );
  it.each(['scope', 'repository', 'suspended', 'metadata'])(
    'refuses mutation for invalid GitHub authority: %s',
    (variant) => {
      const result = run(variant);
      expect(result.status).not.toBe(0);
      expect(result.output).not.toMatch(/PRIVATE_CANARY|BEGIN RSA/);
      expect(result.output).toContain('"posts":0,"closes":0');
    }
  );
  it('inspects an already closed owned issue without recreating or changing it', () => {
    const result = run('', {
      operation: 'inspect',
      issueNumber: 7,
      startedAt: '2026-12-08T22:00:00.000Z',
      expectedDeliveryIds: ['12345678-1234-1234-1234-123456789abc'],
    });
    expect(result.status).toBe(0);
    expect(result.output).toContain('12345678-1234-1234-1234-123456789abc');
    expect(result.output).not.toContain('githubOriginatedFixturePlanned');
    expect(result.output).toContain('"posts":0,"closes":0');
  });
  it('keeps acceptance pending when GitHub has not reported delivery yet', () => {
    const result = run('pending', {
      operation: 'inspect',
      issueNumber: 7,
      startedAt: '2026-12-08T22:00:00.000Z',
      expectedDeliveryIds: ['12345678-1234-1234-1234-123456789abc'],
    });
    expect(result.status).toBe(0);
    expect(result.output).toContain('githubOriginatedDeliveryPending');
    expect(result.output).toContain('"closed":true');
    expect(result.output).not.toContain('"githubOriginatedDelivery":true');
  });
  it('correlates a known durable GUID without routing through a lossy int64 delivery ID', () => {
    const result = run('int64', {
      operation: 'inspect',
      issueNumber: 7,
      startedAt: '2026-12-08T22:00:00.000Z',
      expectedDeliveryIds: ['12345678-1234-1234-1234-123456789abc'],
    });
    expect(result.status).toBe(0);
    expect(result.output).toContain('12345678-1234-1234-1234-123456789abc');
    expect(result.output).toContain('"status":200');
    expect(result.output).toContain('"posts":0,"closes":0');
  });
  it.each([
    ['invalid-guid'],
    ['12345678-1234-1234-1234-123456789abc', '12345678-1234-1234-1234-123456789abc'],
    [],
  ])('refuses invalid expected GUIDs before network: %j', (...ids) => {
    const result = run('', {
      operation: 'inspect',
      issueNumber: 7,
      startedAt: '2026-12-08T22:00:00.000Z',
      expectedDeliveryIds: ids,
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('"requests":0,"posts":0,"closes":0');
  });
  it.each(['delivery-installation', 'delivery-repository'])(
    'does not corroborate a GUID from the wrong metadata scope: %s',
    (variant) => {
      const result = run(variant, {
        operation: 'inspect',
        issueNumber: 7,
        startedAt: '2026-12-08T22:00:00.000Z',
        expectedDeliveryIds: ['12345678-1234-1234-1234-123456789abc'],
      });
      expect(result.status).toBe(0);
      expect(result.output).toContain('githubOriginatedDeliveryPending');
      expect(result.output).toContain('"closed":true');
      expect(result.output).not.toContain('"githubOriginatedDelivery":true');
    }
  );
  it('refuses production before credentials or network access', () => {
    const result = run('', {}, 'production');
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('staging-only');
    expect(result.output).toContain('"requests":0,"posts":0,"closes":0');
  });
  it.each([{ repository: 'test/repo/other' }, { repositoryId: 0 }, { marker: 'arbitrary issue' }])(
    'refuses malformed fixture before access: %j',
    (patch) => {
      const result = run('', patch);
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('"requests":0,"posts":0,"closes":0');
    }
  );
});
