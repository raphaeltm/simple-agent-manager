import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { checkVideo, needsVideo, verifyRecord, videoRecord } from './check-staging-video';
import { evaluate, githubContext, loadWorkflow } from './ci-job-simulator';

const library = 'https://sam.example.com/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library';
const file = '01' + 'A'.repeat(24);
const head = '5f'.repeat(20);
const report = {
  pr: 73,
  head,
  installation: 'staging2',
  duration: 18,
  sha256: '71'.repeat(32),
  url: library + '?preview=' + file,
  cues: [
    { at: 0, label: 'Why', text: 'Missing evidence used to allow a merge.' },
    { at: 6, label: 'Change', text: 'Moved the check to a required job after the first trial.' },
    { at: 12, label: 'Proof', text: 'The highlighted job now fails for this backend fix.' },
  ],
};

describe('staging proof on the required merge path', () => {
  it('uses the required full-history job for ready PRs including edits and forks', () => {
    const jobs = loadWorkflow().jobs;
    const job = jobs['secret-scan']!;
    expect(jobs['durable-object-workers']!.needs).toContain('secret-scan');
    const step = job.steps!.find((s) => s.run?.includes('check-staging-video.ts'))!;
    for (const [eventName, draft, expected] of [
      ['pull_request', false, true],
      ['pull_request', true, false],
      ['push', false, false],
      ['workflow_dispatch', false, false],
    ] as const) {
      const github = githubContext({ eventName, draft, filters: [] });
      expect(evaluate(step.if!, { github })).toBe(expected);
    }
    expect(step.env?.GITHUB_TOKEN).toBe('${{ github.token }}');
    expect(step.env?.SAM_VIDEO_LIBRARY).toContain('/library');
    expect(job).toHaveProperty('permissions', {
      actions: 'read',
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(job.steps![0]).toHaveProperty(['with', 'fetch-depth'], 0);
  });

  it('uses both sides of renames, including a backend deletion hidden among docs', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'video-diff-'));
    const git = (...args: string[]) =>
      execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8' }).trim();
    const commit = () => {
      git('add', '.');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'step');
      return git('rev-parse', 'HEAD');
    };
    try {
      git('init', '-q');
      writeFileSync(join(cwd, 'worker.go'), 'package main');
      const base = commit();
      writeFileSync(join(cwd, 'README.md'), 'docs');
      expect(needsVideo(base, commit(), cwd)).toBe(false);
      renameSync(join(cwd, 'worker.go'), join(cwd, 'worker.md'));
      expect(needsVideo(base, commit(), cwd)).toBe(true);
      expect(() => needsVideo('a'.repeat(40), base, cwd)).toThrow();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('accepts a verified timeline in a larger PR body with Windows line endings', () => {
    const body = '## Summary\n\nAPI fix\n\n' + videoRecord(report) + '\n\n## Review\nDone';
    expect(() => verifyRecord(body.replaceAll('\n', '\r\n'), 73, head, library)).not.toThrow();
  });

  it.each([
    ['no video', 'N/A: no UI'],
    ['placeholder', '### Staging video\nTODO'],
    ['comment', '<!--\n' + videoRecord(report) + '\n-->'],
    ['unclosed comment', '<!--'.repeat(500) + '\n' + videoRecord(report)],
    ['example', '~~~\n' + videoRecord(report) + '\n~~~'],
    ['duplicate', videoRecord(report) + '\n' + videoRecord(report)],
    ['wrong head', videoRecord({ ...report, head: 'a'.repeat(40) })],
    ['wrong PR', videoRecord({ ...report, pr: 12 })],
    ['wrong project', videoRecord(report).replace('01KHRJGANBBWGDY1NZ0KVF0D4J', file)],
    [
      'foreign URL',
      videoRecord(report).replace('sam.example.com', 'sam.example.com.attacker.test'),
    ],
    ['credentials', videoRecord(report).replace('sam.example.com', 'user@sam.example.com')],
    ['extra query', videoRecord(report).replace(file, file + '&token=private')],
    ['no change explanation', videoRecord(report).replace('Change', 'Intro')],
    ['placeholder text', videoRecord(report).replace(report.cues[1]!.text, 'TBD')],
    ['missing highlight review', videoRecord(report).replace('[x]', '[ ]')],
    ['bad digest', videoRecord(report).replace(report.sha256, 'bad')],
    ['cue after end', videoRecord({ ...report, duration: 12 })],
    [
      'cue order',
      videoRecord({ ...report, cues: [report.cues[0]!, report.cues[2]!, report.cues[1]!] }),
    ],
  ])('rejects %s', (_, body) => expect(() => verifyRecord(body, 73, head, library)).toThrow());

  it('uses current GitHub evidence on reruns, fails closed on read errors and head changes', async () => {
    const env = {
      GITHUB_TOKEN: 'test',
      GITHUB_REPOSITORY: 'owner/repo',
      SAM_VIDEO_LIBRARY: library,
    };
    const api = vi.fn<typeof fetch>();
    const live = (sha: string, body: string) => Response.json({ head: { sha }, body });
    api
      .mockResolvedValueOnce(live(head, videoRecord(report)))
      .mockResolvedValueOnce(live(head, ''))
      .mockResolvedValueOnce(live('old', videoRecord(report)))
      .mockResolvedValueOnce(new Response('', { status: 403 }));
    await checkVideo(73, head, env, api);
    await expect(checkVideo(73, head, env, api)).rejects.toThrow();
    await expect(checkVideo(73, head, env, api)).rejects.toThrow(/head/i);
    await expect(checkVideo(73, head, env, api)).rejects.toThrow(/403/);
    expect(
      api.mock.calls.every(([url]) => String(url).endsWith('/repos/owner/repo/pulls/73'))
    ).toBe(true);
  });
});

// CI validates the receipt without needing media tools. Run the producer integration
// locally with FFmpeg during development and on runners with it installed.
it.skipIf(spawnSync('/usr/bin/ffmpeg', ['-version']).status !== 0)(
  'renders captioned H.264 cuts, checks downloaded bytes and makes a record accepted by CI',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'proof-run-'));
    const source = join(dir, 'input.mp4'),
      out = join(dir, 'output.mp4'),
      download = join(dir, 'download.mp4'),
      plan = join(dir, 'plan.json');
    const tool = join(import.meta.dirname, 'prepare-staging-video.ts');
    const run = (...args: string[]) =>
      execFileSync(process.execPath, ['--import', 'tsx', tool, ...args], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    const verify = () => run('verify', plan, out, download, report.url, '--reviewed');
    try {
      execFileSync('/usr/bin/ffmpeg', [
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=blue:s=320x240:r=24',
        '-t',
        '2',
        source,
      ]);
      const scenes = report.cues.map(({ label, text }, i) => ({
        source,
        start: 0,
        seconds: 1,
        label,
        text,
        speed: i === 1 ? 2 : 1,
        crop: [8, 8, 288, 180],
        highlight: [4, 4, 50, 50],
      }));
      for (const field of ['crop', 'highlight']) {
        writeFileSync(
          plan,
          JSON.stringify({
            pr: 73,
            installation: 'staging2',
            scenes: scenes.map((scene) => ({ ...scene, [field]: undefined })),
          })
        );
        expect(() => run('render', plan, out)).toThrow(/zoom and highlight/);
      }
      writeFileSync(plan, JSON.stringify({ pr: 73, installation: 'staging2', scenes }));
      run('render', plan, out);
      copyFileSync(out, download);
      const record = verify();
      const current = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim();
      verifyRecord(record, 73, current, library);
      expect(record).toContain('00:02 **Proof**');
      writeFileSync(download, 'different');
      expect(verify).toThrow(/separate Library download/);
      copyFileSync(out, download);
      scenes[0]!.highlight = [10, 4, 50, 50];
      writeFileSync(plan, JSON.stringify({ pr: 73, installation: 'staging2', scenes }));
      expect(verify).toThrow(/Wrong revision/);
      const extra = join(dir, 'extra.mp4');
      execFileSync('/usr/bin/ffmpeg', [
        '-loglevel',
        'error',
        '-i',
        out,
        '-map',
        '0:v',
        '-map',
        '0:v',
        '-c',
        'copy',
        extra,
      ]);
      copyFileSync(extra, download);
      expect(() => run('verify', plan, extra, download, report.url, '--reviewed')).toThrow(
        /Invalid|stream/
      );
      copyFileSync(out, download);
      writeFileSync(plan, JSON.stringify({ pr: 74, installation: 'staging2', scenes }));
      expect(verify).toThrow(/Wrong revision/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30000
);

it(
  'runs the actual gate from an event and rejects a live edit removing evidence',
  () => exerciseReceipt('history'),
  30000
);
it(
  'checks public content and test changes with a real receipt',
  () => exerciseReceipt('pages'),
  30000
);

async function exerciseReceipt(scenario: 'pages' | 'history') {
  const cwd = mkdtempSync(join(tmpdir(), 'proof-cli-'));
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8' }).trim();
  let body = '',
    sha = '';
  let priorPr = 73;
  let expired = false;
  let origin = '',
    receipt = '',
    workflowPath = '.github/workflows/ci.yml';
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/repos/owner/repo/actions/artifacts?name=')) {
      const match = req.url.endsWith(receipt) && receipt;
      return res.end(
        JSON.stringify({
          artifacts: match
            ? [{ name: receipt, expired, workflow_run: { id: 5, head_sha: origin } }]
            : [],
        })
      );
    }
    if (req.url === '/repos/owner/repo/actions/runs/5') {
      return res.end(
        JSON.stringify({
          event: 'pull_request',
          path: workflowPath,
          head_sha: origin,
          pull_requests: [{ number: priorPr }],
        })
      );
    }
    if (req.url !== '/repos/owner/repo/pulls/73') res.statusCode = 404;
    res.end(JSON.stringify({ head: { sha }, body }));
  });
  try {
    git('init', '-q');
    const commit = () => {
      git('add', '.');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-qm',
        'state'
      );
      return git('rev-parse', 'HEAD');
    };
    const base = commit();
    const content = 'apps/www/src/content/docs/docs/';
    const page = content + 'guides/setup.mdx';
    const links = content + 'links.md';
    const references = '[Read][start] ![Image][start]\n\n[start]: /start\n[other]: /other';
    const setup = "import Help from './Help.astro'\n\n<Help />\n\nStart here.";
    mkdirSync(join(cwd, content, 'guides'), { recursive: true });
    writeFileSync(join(cwd, page), setup);
    writeFileSync(join(cwd, links), references);
    writeFileSync(join(cwd, 'backend.go'), 'package main');
    sha = commit();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('HTTP fixture missing');
    const event = join(cwd, '.git', 'event.json');
    body = videoRecord({ ...report, head: sha });
    writeFileSync(
      event,
      JSON.stringify({ pull_request: { number: 73, base: { sha: base }, head: { sha }, body } })
    );
    const env = {
      ...process.env,
      GITHUB_TOKEN: 'fixture',
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_API_URL: 'http://127.0.0.1:' + addr.port,
      GITHUB_EVENT_PATH: event,
      GITHUB_OUTPUT: join(cwd, '.git', 'output'),
      RUNNER_TEMP: join(cwd, '.git'),
      SAM_VIDEO_LIBRARY: library,
    };
    const run = () =>
      promisify(execFile)(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          join(import.meta.dirname, 'check-staging-video.ts'),
        ],
        { cwd, env }
      );
    expect((await run()).stdout).toContain('Verified staging MP4');
    body = 'No UI';
    await expect(run()).rejects.toThrow(/Staging video required/);

    // Every run reads the live body, never the author's event snapshot.
    const recorded = sha;
    origin = recorded;
    receipt = readFileSync(join(env.RUNNER_TEMP, 'staging-receipt.txt'), 'utf8');
    expect(receipt).toMatch(/^staging-73-[a-f0-9]{64}$/);
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain('receipt=' + receipt);
    body = videoRecord({ ...report, head: recorded });
    const push = (path: string, value: string, mode = 0o644) => {
      writeFileSync(join(cwd, path), value, { mode });
      sha = commit();
      writeFileSync(
        event,
        JSON.stringify({ pull_request: { number: 73, base: { sha: base }, head: { sha } } })
      );
    };
    if (scenario === 'pages') {
      mkdirSync(join(cwd, content, 'architecture'), { recursive: true });
      const security = content + 'architecture/security.md';
      push(security, 'Read the guide.');
      const siteProof = 'secret-scan, test-packages, workspace-quality-surfaces';
      expect((await run()).stdout).toContain(siteProof);
      expired = true;
      await expect(run()).rejects.toThrow(/No matching prior receipt/);
      expired = false;
      push(page, setup.replace('Start here.', 'Read this first.'));
      expect((await run()).stdout).toContain(siteProof);
      mkdirSync(join(cwd, 'scripts/quality'), { recursive: true });
      push('scripts/quality/deploy-reusable-workflow.test.ts', 'test');
      expect((await run()).stdout).toContain('deploy-scripts, ' + siteProof);
      expect(readFileSync(env.GITHUB_OUTPUT, 'utf8').trim().split('\n').at(-1)).toBe(
        'proof=' + JSON.stringify(['deploy-scripts', ...siteProof.split(', ')])
      );
      const refused: [string, string, number?][] = [
        [links, references.replace('[Read][start]', '[Read][other]')],
        [links, references.replace('[Image][start]', '[Image][other]')],
        [content + 'help.astro', 'component'],
        ['apps/www/astro.config.ts', 'config'],
        ['apps/www/src/help.md', 'outside content'],
        [page, setup.replace('Help.astro', 'Other.astro')],
        [page, setup.replace('<Help />', '<Help active />')],
        [page, setup + '\n\n{load()}'],
        [security, '<script>load()</script>'],
        [security, '```mermaid\ngraph LR\nA --> B\n```'],
        [security, ':::note\nMessage\n:::'],
        [security, 'Executable', 0o755],
        [security, '---\ninteractive: scheduler\n---\nContent'],
        [security, '[Read](javascript:load)'],
      ];
      for (const [index, [path, value, mode]] of refused.entries()) {
        git('switch', '-q', '-c', 'new-proof-' + index, recorded);
        mkdirSync(join(cwd, content, 'architecture'), { recursive: true });
        push(path, value, mode);
        await expect(run(), path).rejects.toThrow(/recording must cover/);
      }
      return;
    }
    push('README.md', 'documentation');
    expect((await run()).stdout).toContain('Reused');
    body = videoRecord({ ...report, head: recorded, sha256: 'f'.repeat(64) });
    await expect(run()).rejects.toThrow(/No matching prior receipt/);
    body = videoRecord({ ...report, head: recorded });
    workflowPath = '.github/workflows/other.yml';
    await expect(run()).rejects.toThrow(/not recorded by PR CI/);
    workflowPath = '.github/workflows/ci.yml';
    priorPr = 74;
    await expect(run()).rejects.toThrow(/not recorded by PR CI/);
    priorPr = 73;
    origin = base;
    await expect(run()).rejects.toThrow(/No matching prior receipt/);
    origin = recorded;
    mkdirSync(join(cwd, 'apps/web/tests/unit'), { recursive: true });
    push('apps/web/tests/unit/example.test.ts', 'test');
    expect((await run()).stdout).toContain('test-web');
    body = videoRecord({ ...report, head: base });
    await expect(run()).rejects.toThrow(/recording must cover/);
    body = videoRecord({ ...report, head: recorded, pr: 74 });
    await expect(run()).rejects.toThrow(/Staging video required/);
    body = videoRecord({ ...report, head: recorded });
    push('backend.go', 'runtime change');
    await expect(run()).rejects.toThrow(/Staging video required/);
    push('backend.go', 'package main');
    await expect(run()).rejects.toThrow(/Staging video required/);

    git('switch', '-q', '-c', 'topic', recorded);
    push('README.md', 'one');
    const topic = sha;
    git('switch', '-q', '-c', 'other', recorded);
    push('AGENTS.md', 'policy');
    await expect(run()).rejects.toThrow(/Staging video required/);
    git('switch', '-q', '-c', 'notes', recorded);
    mkdirSync(join(cwd, 'tasks'));
    push('tasks/task.md', 'notes');
    expect((await run()).stdout).toContain('Reused');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'merge', '-q', topic);
    push('README.md', 'two');
    await expect(run()).rejects.toThrow(/recording must cover/);
  } finally {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}
