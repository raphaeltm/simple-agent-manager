import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as v from 'valibot';

import { readConfig } from '../deploy/staging-service-lib.mjs';
import { proofJobs, reuseJobs } from './staging-proof';

const sha = v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/));
const prEvent = v.object({
  pull_request: v.object({
    number: v.pipe(v.number(), v.integer(), v.minValue(1)),
    head: v.object({ sha }),
    base: v.object({ sha }),
  }),
});
const heading = '### Staging video';
const review =
  '- [x] Reviewed the downloaded MP4 for readable captions, zoom and highlights, accurate results and privacy.';
const guide = 'See scripts/quality/staging-video.md.';
export interface VideoRecord {
  pr: number;
  head: string;
  installation: string;
  duration: number;
  sha256: string;
  url: string;
  cues: { at: number; label: string; text: string }[];
}

export function needsVideo(base: string, head: string, cwd = process.cwd()): boolean {
  return proofJobs(base, head, cwd) === null;
}

function time(at: number) {
  return [Math.floor(at / 60), at % 60].map((n) => String(n).padStart(2, '0')).join(':');
}

export function videoRecord(r: VideoRecord): string {
  return [
    heading,
    '',
    '[Watch the MP4](' +
      r.url +
      ') · ' +
      r.installation +
      ' · ' +
      r.duration +
      's · PR #' +
      r.pr +
      ' · `' +
      r.head +
      '`',
    '',
    ...r.cues.map((c) => '- ' + time(c.at) + ' **' + c.label + '** ' + c.text),
    '',
    review,
    '',
    'SHA-256 `' + r.sha256 + '`',
  ].join('\n');
}

function requireEvidence(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error('Staging video required. ' + reason + ' ' + guide);
}

// Scan once even if a body contains many unmatched comment openings.
function withoutComments(body: string): string {
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < body.length) {
    const start = body.indexOf('<!--', cursor);
    if (start === -1) {
      parts.push(body.slice(cursor));
      break;
    }
    parts.push(body.slice(cursor, start));
    const end = body.indexOf('-->', start + 4);
    if (end === -1) break;
    cursor = end + 3;
  }
  return parts.join('');
}

// Consume each line once; an unmatched fence hides the rest of the example. Keeping its
// marker and width avoids a multi-line backreference scanning repeatedly for a closing fence.
function withoutFences(body: string): string {
  const visible: string[] = [];
  let fence: { marker: string; width: number } | undefined;
  for (const line of body.split('\n')) {
    const [prefix = '', run = ''] = /^ {0,3}(`{3,}|~{3,})/.exec(line) ?? [];
    if (!fence) {
      if (run) fence = { marker: run.charAt(0), width: run.length };
      else visible.push(line);
    } else if (
      run.startsWith(fence.marker) &&
      run.length >= fence.width &&
      /^[ \t]*$/.test(line.slice(prefix.length))
    ) {
      fence = undefined;
    }
  }
  return visible.join('\n');
}

// CI checks the visible receipt. Private bytes are decoded by the local producer.
export function verifyRecord(
  body: string,
  pr: number,
  head: string,
  library: string,
  base?: string
) {
  const visible = withoutFences(withoutComments(body).replaceAll('\r\n', '\n'));
  const sections = visible.split(/^### Staging video[ \t]*$/m);
  requireEvidence(sections.length === 2, 'Add one visible Staging video section.');
  const lines = ((sections[1] ?? '').split(/^#{1,6} /m)[0] ?? '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean);
  const receipt =
    'staging-' + pr + '-' + createHash('sha256').update(lines.join('\n')).digest('hex');
  const title = lines
    .shift()
    ?.match(
      /^\[Watch the MP4\]\(([^\s()]+)\) · ([a-z][a-z0-9-]*) · ([1-9]\d*)s · PR #(\d+) · `([a-f0-9]{40})`$/
    );
  requireEvidence(
    title?.[4] === String(pr) && title[5],
    'Regenerate the record for this PR and current head.'
  );
  requireEvidence(
    Object.hasOwn(readConfig(), title[2] ?? ''),
    'Use an installation registered in scripts/deploy/staging-services.json.'
  );
  const link = title[1] ?? '';
  const prefix = library + '?preview=';
  requireEvidence(
    link.startsWith(prefix) && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(link.slice(prefix.length)),
    'Use the project Library preview link.'
  );
  requireEvidence(
    /^SHA-256 `[a-f0-9]{64}`$/.test(lines.pop() ?? ''),
    'Verify the uploaded file and include its digest.'
  );
  requireEvidence(lines.pop() === review, 'Review playback, annotations and privacy.');
  const duration = Number(title[3]);
  let last = -1;
  const labels = new Set<string>();
  for (const line of lines) {
    const cue = /^- (\d{2,}):([0-5]\d) \*\*(Why|Change|Proof)\*\* (.+)$/.exec(line);
    requireEvidence(cue, 'Include timed Why, Change and Proof captions.');
    const at = Number(cue[1]) * 60 + Number(cue[2]);
    requireEvidence(
      Number.isSafeInteger(duration) && at > last && at < duration && (last >= 0 || at === 0),
      'Use increasing timestamps from 00:00 within the MP4.'
    );
    const text = (cue[4] ?? '').trim();
    requireEvidence(
      !/^(?:todo|tbd|n\/a|placeholder|pending|\.\.\.)\b/i.test(text) &&
        text.split(/\s+/).filter((word) => /\p{L}/u.test(word)).length >= 2 &&
        !/[<>]/.test(text),
      'Replace caption placeholders with specific explanations.'
    );
    labels.add(cue[3] ?? '');
    last = at;
  }
  requireEvidence(
    labels.size === 3,
    'Explain why this matters, what changed during development and what proves the result.'
  );
  const recorded = title[5];
  if (recorded === head) return { recorded, receipt, jobs: ['secret-scan'] };
  const jobs = base && reuseJobs(base, head, recorded);
  requireEvidence(
    jobs,
    'The recording must cover this head. Only subsequent docs, tests or notes can reuse it.'
  );
  return { recorded, receipt, jobs };
}

export async function checkVideo(
  pr: number,
  head: string,
  env: NodeJS.ProcessEnv = process.env,
  request: typeof fetch = fetch,
  base?: string
) {
  const { GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token, SAM_VIDEO_LIBRARY: library } = env;
  if (!repo || !token || !library)
    throw new Error('Missing PR read token, repository or project Library configuration.');
  const get = (path: string) =>
    request((env.GITHUB_API_URL ?? 'https://api.github.com') + '/repos/' + repo + path, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(Number(env.PR_EVIDENCE_API_TIMEOUT_MS) || 10_000),
    });
  const res = await get('/pulls/' + pr);
  if (!res.ok) throw new Error('Cannot read live video evidence. GitHub HTTP ' + res.status);
  const live = v.safeParse(
    v.object({ head: v.object({ sha: v.string() }), body: v.nullable(v.string()) }),
    await res.json()
  );
  if (!live.success || live.output.head.sha !== head)
    throw new Error('Missing or changed PR head. Rerun CI on the current revision.');
  const { recorded, receipt, jobs } = verifyRecord(live.output.body ?? '', pr, head, library, base);
  if (recorded === head) {
    // Upload only a fingerprint. The receipt includes the PR, SHA, Library
    // link, timeline and video digest, never the private bytes.
    if (env.GITHUB_OUTPUT && env.RUNNER_TEMP) {
      writeFileSync(join(env.RUNNER_TEMP, 'staging-receipt.txt'), receipt, { flag: 'wx' });
      appendFileSync(env.GITHUB_OUTPUT, 'receipt=' + receipt + '\n');
    }
    return jobs;
  }

  // A commit in the history alone does not establish a previous recording.
  const artifacts = await get('/actions/artifacts?name=' + receipt);
  requireEvidence(artifacts.ok, 'Cannot look up the prior receipt.');
  const result = v.safeParse(
    v.object({
      artifacts: v.array(
        v.object({
          name: v.string(),
          expired: v.boolean(),
          workflow_run: v.object({ id: v.pipe(v.number(), v.integer()), head_sha: sha }),
        })
      ),
    }),
    await artifacts.json()
  );
  const match =
    result.success &&
    result.output.artifacts.find(
      (a) => !a.expired && a.name === receipt && a.workflow_run.head_sha === recorded
    );
  requireEvidence(match, 'No matching prior receipt. Record the current head.');
  const run = await get('/actions/runs/' + match.workflow_run.id);
  requireEvidence(run.ok, 'Cannot verify the prior run.');
  const origin = v.safeParse(
    v.object({
      event: v.literal('pull_request'),
      path: v.literal('.github/workflows/ci.yml'),
      head_sha: v.literal(recorded),
      pull_requests: v.array(v.object({ number: v.number() })),
    }),
    await run.json()
  );
  requireEvidence(
    origin.success && origin.output.pull_requests.some((p) => p.number === pr),
    'Receipt was not recorded by PR CI.'
  );
  console.log(
    'Reused verified record for',
    recorded,
    'on',
    head,
    'with required jobs:',
    jobs.join(', ')
  );
  return jobs;
}

async function main() {
  const event = process.env.GITHUB_EVENT_PATH;
  if (!event) throw new Error('GITHUB_EVENT_PATH is required.');
  const { pull_request: pr } = v.parse(prEvent, JSON.parse(readFileSync(event, 'utf8')));
  let jobs = proofJobs(pr.base.sha, pr.head.sha);
  if (jobs) {
    console.log('No staging turn. Required proof jobs:', jobs.join(', '));
  } else {
    jobs = await checkVideo(pr.number, pr.head.sha, process.env, fetch, pr.base.sha);
    console.log('Verified staging MP4 record and annotation timeline for this PR head.');
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, 'proof=' + JSON.stringify(jobs) + '\n');
  }
}
if (import.meta.url === 'file://' + process.argv[1]) {
  try {
    await main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : 'Cannot verify staging video evidence.');
    process.exitCode = 1;
  }
}
