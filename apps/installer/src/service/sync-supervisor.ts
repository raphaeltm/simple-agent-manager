// The internal repo sync job's container program. It runs as `node -e <source>` in the
// builder image (builder-sync.ts starts it), so it stays self-contained CommonJS text.
//
// It fast-forwards the internal repo's branch to GitHub's, and nothing else:
// - a branch that is not an ancestor of GitHub's was rewritten (agents' push tokens can write
//   any branch, main-integrity.ts). It is repaired: moved back onto GitHub's line from the
//   last commit both share, with forced pushes (`result.repaired`). A branch that shares no
//   history with GitHub's is replaced by GitHub's in one forced push; when that push is
//   refused (too large for one push) the sync fails with `not-fast-forward`;
// - Artifacts caps one push at 64 MiB and 50,000 objects, so a gap larger than the
//   configured per-push budget is split into several pushes along GitHub's first-parent
//   chain, each a fast-forward of the last. Every push is progress: a sync stopped by its
//   deadline resumes from the internal branch next time. A single commit larger than the
//   budget cannot be split and fails with `commit-too-large`; the owner then deletes the
//   repo in the Cloudflare dashboard and the service re-imports it (repo-sync.ts).
// The write token reaches git only through GIT_CONFIG_* environment variables scoped to
// the internal remote: never a URL, a command line or GitHub. Git's output is discarded.
export const SYNC_SUPERVISOR: string = String.raw`
const http = require('node:http');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const env = process.env;
let state = 'running', failure, result;
const remote = env.SAM_SYNC_REMOTE || '', upstream = env.SAM_SYNC_UPSTREAM || '', branch = env.SAM_SYNC_BRANCH || 'main';
const maxBytes = Number(env.SAM_SYNC_MAX_PUSH_BYTES), maxObjects = Number(env.SAM_SYNC_MAX_PUSH_OBJECTS);
const dir = env.SAM_SYNC_DIRECTORY || '/sam/sync';
const gitEnv = {
  PATH: env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: env.HOME || '/root',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'http.' + remote + '.extraHeader',
  GIT_CONFIG_VALUE_0: 'Authorization: Bearer ' + (env.SAM_SYNC_TOKEN || ''),
};
delete env.SAM_SYNC_TOKEN;
// Package installation never needs the internal repo header.
const toolEnv = { PATH: gitEnv.PATH, HOME: gitEnv.HOME };
class Step extends Error { constructor(reason) { super(reason); this.reason = reason; } }
function run(command, args, options) {
  const o = options || {};
  return new Promise(resolve => {
    const child = spawn(command, args, { env: o.env || gitEnv, stdio: [o.input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'] });
    let out = '', lines = 0, size = 0;
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (o.count) { for (const byte of chunk) if (byte === 10) lines++; }
      else if (!o.bytes && out.length < (o.limit || 1048576)) out += chunk;
    });
    child.once('error', () => resolve({ code: -1, out: '', lines, size }));
    child.once('close', code => resolve({ code, out: out.trim(), lines, size }));
    if (o.input !== undefined) child.stdin.end(o.input);
  });
}
const git = (args, options) => run('git', ['-C', dir].concat(args), options);
async function must(args, reason, options) {
  const outcome = await git(args, options);
  if (outcome.code !== 0) throw new Step(reason);
  return outcome;
}
async function head(url, reason) {
  const listed = await run('git', ['ls-remote', '--heads', url, 'refs/heads/' + branch]);
  const hash = /^([a-f0-9]{40})\t/.exec(listed.out);
  if (listed.code !== 0 || !hash) throw new Step(reason);
  return hash[1];
}
// Whether the objects reachable from commit but not from base fit one push. The pack is
// measured without thin deltas, so it is never smaller than what git push sends.
async function fits(base, commit) {
  const objects = await git(['rev-list', '--objects', commit, '^' + base], { count: true });
  if (objects.code !== 0) throw new Step('unexpected');
  if (objects.lines > maxObjects) return false;
  const pack = await git(['pack-objects', '--stdout', '--revs', '-q'], { input: commit + '\n^' + base + '\n', bytes: true });
  if (pack.code !== 0) throw new Step('unexpected');
  return pack.size <= maxBytes;
}
async function main() {
  if (!remote || !upstream || !(maxBytes > 0) || !(maxObjects > 0) || !/^[A-Za-z0-9._-]{1,100}$/.test(branch)) throw new Step('invalid-config');
  if (env.SAM_SYNC_TOOLS_READY !== '1') {
    const tools = await run('sh', ['-c', 'apt-get update -qq && apt-get install -y -qq --no-install-recommends git ca-certificates'], { env: toolEnv });
    if (tools.code !== 0) throw new Step('tools');
  }
  const before = await head(remote, 'fetch-internal');
  let target = await head(upstream, 'fetch-upstream');
  result = { before, upstream: target, after: before, pushes: 0 };
  if (before === target) { result.upToDate = true; state = 'completed'; return; }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  await must(['init', '--quiet', '--bare'], 'unexpected');
  await must(['fetch', '--quiet', '--no-tags', remote, '+refs/heads/' + branch + ':refs/sync/internal'], 'fetch-internal');
  await must(['fetch', '--quiet', '--no-tags', upstream, '+refs/heads/' + branch + ':refs/sync/upstream'], 'fetch-upstream');
  if ((await must(['rev-parse', 'refs/sync/internal'], 'unexpected')).out !== before) throw new Step('fetch-internal');
  // GitHub may have moved since ls-remote; sync to what was fetched.
  target = (await must(['rev-parse', 'refs/sync/upstream'], 'unexpected')).out;
  result.upstream = target;
  let base = before, force = '';
  if ((await git(['merge-base', '--is-ancestor', before, target])).code !== 0) {
    // Rewritten: start from the newest commit both lines share. The internal repo already has
    // its objects, so the gap is measured from it, and the pushes overwrite the branch.
    const shared = await git(['merge-base', before, target]);
    if (shared.code !== 0 || !/^[a-f0-9]{40}$/.test(shared.out)) {
      // No history in common: try to put GitHub's branch back whole. The internal repo may
      // still hold it under other refs; when one push cannot carry it, the owner re-imports.
      if ((await git(['push', '--quiet', remote, '+' + target + ':refs/heads/' + branch])).code !== 0) throw new Step('not-fast-forward');
      result.repaired = true; result.after = target; result.pushes++; state = 'completed'; return;
    }
    base = shared.out; force = '+'; result.repaired = true;
    if (base === target) {
      if ((await git(['push', '--quiet', remote, '+' + target + ':refs/heads/' + branch])).code !== 0) throw new Step('push-rejected');
      result.after = target; result.pushes++; state = 'completed'; return;
    }
  }
  const chain = (await must(['rev-list', '--first-parent', '--reverse', base + '..' + target], 'unexpected', { limit: 67108864 })).out.split('\n').filter(Boolean);
  if (chain[chain.length - 1] !== target) throw new Step('unexpected');
  let start = 0;
  while (base !== target) {
    let next = chain.length - 1;
    if (!(await fits(base, target))) {
      // The furthest first-parent commit whose gap fits; sizes only grow along the chain.
      let low = start, high = chain.length - 2, found = -1;
      while (low <= high) {
        const middle = (low + high) >> 1;
        if (await fits(base, chain[middle])) { found = middle; low = middle + 1; } else high = middle - 1;
      }
      if (found < 0) throw new Step('commit-too-large');
      next = found;
    }
    const commit = chain[next];
    if ((await git(['push', '--quiet', remote, force + commit + ':refs/heads/' + branch])).code !== 0) throw new Step('push-rejected');
    base = commit; start = next + 1; result.after = commit; result.pushes++;
  }
  state = 'completed';
}
main().catch(error => { failure = { reason: error instanceof Step ? error.reason : 'unexpected' }; state = 'failed'; });
http.createServer((req, res) => {
  if (req.method !== 'GET' || req.url !== '/status' || req.headers.authorization !== 'Bearer ' + env.SAM_JOB_NONCE) { res.writeHead(403); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ state, failure, result }));
}).listen(Number(env.SAM_SYNC_PORT) || 8080, '0.0.0.0');
`;
