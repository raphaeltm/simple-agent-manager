// TEMPORARY probe (removed before merge): reproduces the internal repo import's HTTP 413
// on throwaway Artifacts repos in the staging account, and deletes every repo it creates.
// Prints only statuses, error codes/messages and repo metadata (never tokens or remotes).
const token = process.env.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !accountId || process.env.INSTALLER_ENVIRONMENT !== 'staging') throw new Error('staging only');
const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/artifacts/namespaces/default`;
const run = Math.random().toString(16).slice(2, 10);
const URL_ = 'https://github.com/raphaeltm/simple-agent-manager.git';
function scrub(text: string): string {
  return text
    .replace(/"(token|plaintext|remote)":"[^"]*"/g, '"$1":"<redacted>"')
    .replace(/art_[A-Za-z0-9_?=.-]+/g, '<tok>')
    .slice(0, 2000);
}
async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(base + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, text: scrub(text), headers: Object.fromEntries([...response.headers].filter(([k]) => /^(retry-after|content-type|cf-ray)$/i.test(k))) };
}
const cases: [string, Record<string, unknown>][] = [
  ['full', { url: URL_, branch: 'main' }],
  ['d5000', { url: URL_, branch: 'main', depth: 5000 }],
  ['d2000', { url: URL_, branch: 'main', depth: 2000 }],
  ['d1000', { url: URL_, branch: 'main', depth: 1000 }],
  ['d100', { url: URL_, branch: 'main', depth: 100 }],
  ['d1', { url: URL_, branch: 'main', depth: 1 }],
];
const created: string[] = [];
try {
  for (const [label, body] of cases) {
    const name = `probe413-${run}-${label}`;
    const t0 = Date.now();
    const reply = await call('POST', `/repos/${name}/import`, body);
    created.push(name);
    console.log(`IMPORT ${label} ${JSON.stringify(body)} -> HTTP ${reply.status} in ${Date.now() - t0} ms ${JSON.stringify(reply.headers)} ${reply.text}`);
    if (reply.status >= 200 && reply.status < 300) {
      const deadline = Date.now() + 240000;
      for (;;) {
        const repo = await call('GET', `/repos/${name}`);
        const status = /"status":"([^"]*)"/.exec(repo.text)?.[1];
        if (status !== 'importing' || Date.now() > deadline) {
          console.log(`  REPO ${label} after ${Date.now() - t0} ms: HTTP ${repo.status} ${repo.text}`);
          break;
        }
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }
  const empty = `probe413-${run}-empty`;
  const createReply = await call('POST', '/repos', { name: empty, default_branch: 'main' });
  created.push(empty);
  console.log(`CREATE empty -> HTTP ${createReply.status} ${createReply.text}`);
  const repo = await call('GET', `/repos/${empty}`);
  console.log(`  REPO empty: HTTP ${repo.status} ${repo.text}`);
  const log = await call('GET', `/repos/${empty}/log?ref=main&limit=1`);
  console.log(`  LOG empty: HTTP ${log.status} ${log.text}`);
} finally {
  for (const name of created) {
    const reply = await call('DELETE', `/repos/${name}`);
    console.log(`DELETE ${name} -> HTTP ${reply.status}`);
  }
}
