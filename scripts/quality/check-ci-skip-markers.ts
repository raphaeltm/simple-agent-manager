import { readFileSync } from 'node:fs';

import * as v from 'valibot';

const marker = /\[(?:skip ci|ci skip|skip actions|no ci|actions skip)\]|skip-checks:\s*true/i;
const DEFAULT_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 100;
const prSchema = v.object({
  title: v.string(),
  body: v.nullable(v.string()),
  commits: v.pipe(v.number(), v.integer(), v.minValue(1)),
  head: v.object({ sha: v.string() }),
});
const commitsSchema = v.array(v.object({ commit: v.object({ message: v.string() }) }));

function rejectMarker(text: string, source: string): void {
  if (marker.test(text)) {
    throw new Error(
      `CI skip marker in ${source}. Remove it before merging; squash messages inherit these markers and silently prevent main CI, which keeps the commit out of every release.`
    );
  }
}

/** Fail closed: live mutable metadata, every commit, and the event head must agree. */
export async function checkCiSkipMarkers(
  number: number,
  expectedHead: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY)
    throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required.');
  const origin = env.GITHUB_API_URL ?? 'https://api.github.com';
  const timeout = Number(env.PR_EVIDENCE_API_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const request = async (path: string): Promise<unknown> => {
    const response = await fetchImpl(
      `${origin}/repos/${env.GITHUB_REPOSITORY}/pulls/${number}${path}`,
      {
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
        },
        signal: AbortSignal.timeout(timeout),
      }
    );
    if (!response.ok) throw new Error(`Cannot inspect PR squash inputs: HTTP ${response.status}.`);
    return response.json();
  };
  const pr = v.parse(prSchema, await request(''));
  if (pr.head.sha !== expectedHead) throw new Error('PR head changed; run CI on the current head.');
  rejectMarker(pr.title, 'PR title');
  rejectMarker(pr.body ?? '', 'PR body');
  let count = 0;
  let page = 1;
  while (count < pr.commits) {
    const commits = v.parse(
      commitsSchema,
      await request(`/commits?per_page=${PAGE_SIZE}&page=${page}`)
    );
    for (const [index, commit] of commits.entries())
      rejectMarker(commit.commit.message, `branch commit ${count + index + 1}`);
    count += commits.length;
    if (commits.length < PAGE_SIZE) break;
    page += 1;
  }
  if (count !== pr.commits)
    throw new Error(`Incomplete branch commit listing (${count}/${pr.commits}); refusing to pass.`);
  // Pagination is mutable; a concurrent push must not earn a check on the old head.
  const latest = v.parse(prSchema, await request(''));
  if (latest.head.sha !== expectedHead)
    throw new Error('PR head changed while inspecting commits; rerun CI.');
  rejectMarker(latest.title, 'PR title');
  rejectMarker(latest.body ?? '', 'PR body');
  return count;
}

async function main() {
  try {
    const eventSchema = v.object({
      pull_request: v.object({ number: v.number(), head: v.object({ sha: v.string() }) }),
    });
    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (!eventPath) throw new Error('GITHUB_EVENT_PATH is required.');
    const event = v.parse(eventSchema, JSON.parse(readFileSync(eventPath, 'utf8')));
    const count = await checkCiSkipMarkers(event.pull_request.number, event.pull_request.head.sha);
    console.log(`No CI skip markers in PR title, body or ${count} branch commits.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Cannot inspect CI skip markers.');
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
