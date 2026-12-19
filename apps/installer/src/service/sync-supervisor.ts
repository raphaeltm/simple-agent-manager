// The internal repo sync job's container program. It runs as `node -e <source>` in the
// builder image (builder-sync.ts starts it), so it stays self-contained CommonJS text.
//
// It fast-forwards the internal repo's branch to GitHub's, and nothing else:
// - a branch that is not an ancestor of GitHub's was rewritten (agents' push tokens can write
//   any branch, main-integrity.ts). It is repaired: moved back onto GitHub's line from the
//   last commit both share, with forced pushes (`result.repaired`). A branch that shares no
//   history with GitHub's (GitHub's history was rewritten) is refilled from GitHub's root
//   commit in pushes, like an empty repo (`result.refilled`);
// - Artifacts caps one push at 64 MiB and 50,000 objects, so a gap larger than the
//   configured per-push budget is split into several pushes along GitHub's first-parent
//   chain, each a fast-forward of the last. Every push is progress: a sync stopped by its
//   deadline resumes from the internal branch next time. A step larger than the budget by
//   itself has its blobs pushed ahead of it in batches (`carry`); only a single blob larger
//   than a push fails, with `commit-too-large`;
// - an internal repo with no branch yet (just created, repo-sync.ts) is filled the same way
//   from GitHub's root commit, so it holds the complete, non-shallow history.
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
      // A measurement past its ceiling has its answer: stop producing the rest.
      if (o.stopAfter && size > o.stopAfter) child.kill();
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
// The branch's commit, or '' when the remote answered but has no such branch (a new, empty
// internal repo); only the internal repo may be empty.
async function head(url, reason, allowEmpty) {
  const listed = await run('git', ['ls-remote', '--heads', url, 'refs/heads/' + branch]);
  const hash = /^([a-f0-9]{40})\t/.exec(listed.out);
  if (listed.code === 0 && !listed.out && allowEmpty) return '';
  if (listed.code !== 0 || !hash) throw new Step(reason);
  return hash[1];
}
const count = async commit => Number((await must(['rev-list', '--count', '--first-parent', commit], 'unexpected')).out);
// Whether the objects reachable from commits but from none of bases fit one push. The pack
// is measured without thin deltas, so it is never smaller than what git push sends. An empty
// base (a fill of an empty repo) excludes nothing.
async function fits(bases, commits) {
  const revs = [].concat(commits).concat(bases.filter(Boolean).map(base => '^' + base));
  const objects = await git(['rev-list', '--objects'].concat(revs), { count: true });
  if (objects.code !== 0) throw new Step('unexpected');
  if (objects.lines > maxObjects) return false;
  const pack = await git(['pack-objects', '--stdout', '--revs', '-q'], { input: revs.join('\n') + '\n', bytes: true, stopAfter: maxBytes });
  if (pack.size > maxBytes) return false;
  if (pack.code !== 0) throw new Step('unexpected');
  return true;
}
// One first-parent step can be larger than a push by itself: SAM main has an 81 MB commit of
// screenshots (76ebfeb9), above Artifacts' 64 MiB per-push cap. Its new blobs are then pushed
// ahead of it in batches on a temporary branch. Each batch is a commit, child of the batch
// before, whose tree lists every blob carried so far. git push leaves out only what the
// trees of the pushed commits' parents hold, so each batch push sends just its new blobs,
// and the step goes in the same push as a closing commit whose parents are the last batch
// and the step: that push then carries little more than the step's commits and trees. The
// carrier commits have a fixed identity and date, so a retried batch is the same commit.
const CARRIER = 'refs/heads/sam-internal-fill';
const carrierEnv = Object.assign({}, gitEnv, {
  GIT_AUTHOR_NAME: 'SAM', GIT_AUTHOR_EMAIL: 'sam@localhost', GIT_AUTHOR_DATE: '1970-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'SAM', GIT_COMMITTER_EMAIL: 'sam@localhost', GIT_COMMITTER_DATE: '1970-01-01T00:00:00Z',
});
async function carrier(blobs, parents) {
  const listing = blobs.map((blob, index) => '100644 blob ' + blob + '\t' + String(index).padStart(6, '0')).join('\n') + '\n';
  const tree = (await must(['mktree'], 'unexpected', { input: blobs.length ? listing : '' })).out;
  const args = ['commit-tree', tree, '-m', 'SAM internal repo fill'];
  for (const parent of parents.filter(Boolean)) args.push('-p', parent);
  return (await must(args, 'unexpected', { env: carrierEnv })).out;
}
// Pushes the blobs of one oversized step ahead of it; returns the closing commit to push
// with the step to CARRIER.
async function carry(base, commit) {
  const listed = await must(['rev-list', '--objects', commit].concat(base ? ['^' + base] : []), 'unexpected', { limit: 67108864 });
  const ids = listed.out.split('\n').map(line => line.slice(0, 40)).filter(id => /^[a-f0-9]{40}$/.test(id));
  const typed = await must(['cat-file', '--batch-check=%(objectname) %(objecttype)'], 'unexpected', { input: ids.join('\n') + '\n', limit: 67108864 });
  const blobs = typed.out.split('\n').filter(line => line.endsWith(' blob')).map(line => line.slice(0, 40));
  // Plan every batch first. The plan is deterministic, so an attempt that follows an
  // interrupted one finds the batch the internal repo already holds and pushes only the rest.
  const plan = [];
  let tip = '', from = 0, size = Math.min(blobs.length, maxObjects - 2);
  while (from < blobs.length) {
    size = Math.min(size, blobs.length - from);
    let made = await carrier(blobs.slice(0, from + size), [tip]);
    while (!(await fits([base, tip], made))) {
      // A single blob larger than a push cannot be carried at all.
      if (size === 1) throw new Step('commit-too-large');
      size = Math.ceil(size / 2);
      made = await carrier(blobs.slice(0, from + size), [tip]);
    }
    plan.push(made); tip = made; from += size;
  }
  const held = /^([a-f0-9]{40})\t/.exec((await run('git', ['ls-remote', '--heads', remote, CARRIER])).out);
  const resumeAt = held ? plan.indexOf(held[1]) + 1 : 0;
  for (let index = resumeAt; index < plan.length; index++) {
    // The first batch pushed replaces whatever else an interrupted fill left on the branch.
    const refspec = (index === 0 ? '+' : '') + plan[index] + ':' + CARRIER;
    if ((await git(['push', '--quiet', remote, refspec])).code !== 0) throw new Step('push-rejected');
    result.carried = (result.carried || 0) + 1;
  }
  const closing = await carrier([], [tip, commit]);
  if (!(await fits([base, tip], [commit, closing]))) throw new Step('commit-too-large');
  return closing;
}
async function main() {
  if (!remote || !upstream || !(maxBytes > 0) || !(maxObjects > 0) || !/^[A-Za-z0-9._-]{1,100}$/.test(branch)) throw new Step('invalid-config');
  if (env.SAM_SYNC_TOOLS_READY !== '1') {
    const tools = await run('sh', ['-c', 'apt-get update -qq && apt-get install -y -qq --no-install-recommends git ca-certificates'], { env: toolEnv });
    if (tools.code !== 0) throw new Step('tools');
  }
  const before = await head(remote, 'fetch-internal', true);
  let target = await head(upstream, 'fetch-upstream');
  result = { before: before || undefined, upstream: target, after: before || undefined, pushes: 0 };
  if (before === target) { result.upToDate = true; state = 'completed'; return; }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  await must(['init', '--quiet', '--bare'], 'unexpected');
  await must(['fetch', '--quiet', '--no-tags', upstream, '+refs/heads/' + branch + ':refs/sync/upstream'], 'fetch-upstream');
  // GitHub may have moved since ls-remote; sync to what was fetched.
  target = (await must(['rev-parse', 'refs/sync/upstream'], 'unexpected')).out;
  result.upstream = target;
  // The internal branch is read only when GitHub's history lacks its commit (a rewrite): a
  // fill or a fast-forward never downloads what the internal repo already holds.
  if (before && (await git(['cat-file', '-e', before + '^{commit}'])).code !== 0) {
    // Agent-writable objects: checked as they arrive.
    await must(['-c', 'transfer.fsckObjects=true', 'fetch', '--quiet', '--no-tags', remote, '+refs/heads/' + branch + ':refs/sync/internal'], 'fetch-internal');
    if ((await must(['rev-parse', 'refs/sync/internal'], 'unexpected')).out !== before) throw new Step('fetch-internal');
  }
  // Progress counts GitHub's first-parent commits: total, and how many the internal branch holds.
  result.total = await count(target);
  let base = before, force = '';
  if (!base) result.done = 0;
  else if ((await git(['merge-base', '--is-ancestor', before, target])).code === 0) result.done = await count(before);
  else {
    // Rewritten: start from the newest commit both lines share. The internal repo already has
    // its objects, so the gap is measured from it, and the pushes overwrite the branch.
    const shared = await git(['merge-base', before, target]);
    if (shared.code !== 0 || !/^[a-f0-9]{40}$/.test(shared.out)) {
      // No history in common (GitHub's history was rewritten, or the internal main replaced).
      // Another internal branch may still hold part of GitHub's line: git push leaves out
      // what it holds, so start from the furthest one. Otherwise refill GitHub's whole line
      // from its root, in pushes like a fill of an empty repo. Only the first push
      // overwrites the branch; the rest fast-forward it.
      base = ''; force = '+'; result.refilled = true;
      let best = 0;
      const heads = (await run('git', ['ls-remote', '--heads', remote], { limit: 4194304 })).out.split('\n');
      for (const line of heads) {
        const hash = /^([a-f0-9]{40})\t/.exec(line);
        if (!hash || hash[1] === before || (await git(['cat-file', '-e', hash[1] + '^{commit}'])).code !== 0) continue;
        if ((await git(['merge-base', '--is-ancestor', hash[1], target])).code !== 0) continue;
        const reach = await count(hash[1]);
        if (reach > best) { best = reach; base = hash[1]; }
      }
      if (!base) result.done = 0;
    } else {
      base = shared.out; force = '+'; result.repaired = true;
    }
  }
  if (base === target) {
    // The internal main ran ahead of GitHub's: move it back.
    if ((await git(['push', '--quiet', remote, '+' + target + ':refs/heads/' + branch])).code !== 0) throw new Step('push-rejected');
    result.after = target; result.pushes++; result.done = result.total; state = 'completed'; return;
  }
  const chain = (await must(['rev-list', '--first-parent', '--reverse', base ? base + '..' + target : target], 'unexpected', { limit: 67108864 })).out.split('\n').filter(Boolean);
  if (chain[chain.length - 1] !== target) throw new Step('unexpected');
  if (result.done === undefined) result.done = result.total - chain.length;
  let start = 0;
  while (base !== target) {
    let next = chain.length - 1, closing = '';
    if (!(await fits([base], target))) {
      // The furthest first-parent commit whose gap fits; sizes only grow along the chain.
      let low = start, high = chain.length - 2, found = -1;
      while (low <= high) {
        const middle = (low + high) >> 1;
        if (await fits([base], chain[middle])) { found = middle; low = middle + 1; } else high = middle - 1;
      }
      next = found;
      if (found < 0) { next = start; closing = await carry(base, chain[next]); }
    }
    const commit = chain[next];
    const refspecs = [force + commit + ':refs/heads/' + branch].concat(closing ? [closing + ':' + CARRIER] : []);
    if ((await git(['push', '--quiet', remote].concat(refspecs))).code !== 0) throw new Step('push-rejected');
    base = commit; start = next + 1; result.after = commit; result.pushes++;
    result.done = result.total - (chain.length - start);
    // The carried blobs are reachable from the branch now; a failed delete is retried next time.
    if (closing) await git(['push', '--quiet', remote, ':' + CARRIER]);
    // After a refill's first push the branch is on GitHub's line: the rest fast-forward.
    if (result.refilled) force = '';
  }
  // A carrier branch left by an interrupted run is removed once main is complete.
  if ((await run('git', ['ls-remote', '--heads', remote, CARRIER])).out) await git(['push', '--quiet', remote, ':' + CARRIER]);
  state = 'completed';
}
main().catch(error => { failure = { reason: error instanceof Step ? error.reason : 'unexpected' }; state = 'failed'; });
http.createServer((req, res) => {
  if (req.method !== 'GET' || req.url !== '/status' || req.headers.authorization !== 'Bearer ' + env.SAM_JOB_NONCE) { res.writeHead(403); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ state, failure, result }));
}).listen(Number(env.SAM_SYNC_PORT) || 8080, '0.0.0.0');
`;
