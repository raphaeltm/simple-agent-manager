// A stateful stand-in for the Cloudflare Artifacts REST API (internal-repo.ts), shaped on
// the documented routes and the error codes observed on the staging account (2026-12-10):
// a missing repo answers 404 with code 10200, a token without the permission 403.
export interface FakeRepo {
  importing: boolean;
  commits: Set<string>;
  files: Map<string, string>;
}
export interface FakeToken {
  id: string;
  repo: string;
  scope: string;
  ttl: number;
  plaintext: string;
  revoked: boolean;
}
export function fakeArtifacts(account: string) {
  const state = {
    mode: 'ok' as 'ok' | 'forbidden' | 'no-product',
    repos: new Map<string, FakeRepo>(),
    imports: [] as { name: string; body: Record<string, unknown> }[],
    deletes: [] as string[],
    tokens: [] as FakeToken[],
    fileReads: [] as string[],
    /** Token revocations Cloudflare answers with a 500 before it accepts them. */
    failRevokes: 0,
  };
  const prefix = `https://api.cloudflare.com/client/v4/accounts/${account}/artifacts/namespaces/default`;
  const error = (status: number, code: number) =>
    Response.json(
      { success: false, errors: [{ code, message: 'fake' }], result: null },
      { status }
    );
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  async function handle(url: string, init: RequestInit = {}): Promise<Response> {
    if (!url.startsWith(prefix)) return error(404, 7003);
    if (state.mode === 'forbidden') return error(403, 10000);
    if (state.mode === 'no-product') return error(404, 7003);
    const parsed = new URL(url);
    const parts = parsed.pathname.slice(new URL(prefix).pathname.length).split('/').filter(Boolean);
    const method = init.method ?? 'GET';
    if (parts[0] === 'tokens' && method === 'POST') {
      const body = JSON.parse(String(init.body)) as { repo: string; scope: string; ttl: number };
      if (!state.repos.has(body.repo)) return error(404, 10200);
      const token: FakeToken = {
        id: 'tok' + String(state.tokens.length + 1),
        repo: body.repo,
        scope: body.scope,
        ttl: body.ttl,
        plaintext: `art_v2_x_${'9'.repeat(30)}${String(state.tokens.length + 1).padStart(10, '0')}?expires=1999999999`,
        revoked: false,
      };
      state.tokens.push(token);
      return ok({ id: token.id, plaintext: token.plaintext, scope: token.scope, expires_at: 'x' });
    }
    if (parts[0] === 'tokens' && method === 'DELETE' && state.failRevokes > 0) {
      state.failRevokes--;
      return error(500, 10001);
    }
    if (parts[0] === 'tokens' && method === 'DELETE') {
      const token = state.tokens.find((t) => t.id === parts[1]);
      if (token) token.revoked = true;
      return ok({ id: parts[1] });
    }
    if (parts[0] !== 'repos' || !parts[1]) return error(404, 7003);
    const name = parts[1];
    const repo = state.repos.get(name);
    if (parts[2] === 'import' && method === 'POST') {
      if (repo) return error(409, 10409);
      state.imports.push({ name, body: JSON.parse(String(init.body)) });
      state.repos.set(name, { importing: true, commits: new Set(), files: new Map() });
      return ok({ id: 'repo', name, remote: 'ignored', token: 'art_v2_x_import-token-never-kept' });
    }
    if (!repo) return error(404, 10200);
    if (parts.length === 2 && method === 'DELETE') {
      state.repos.delete(name);
      state.deletes.push(name);
      return ok({ id: 'repo' });
    }
    if (parts.length === 2) return ok({ id: 'repo', name, default_branch: 'main' });
    if (repo.importing) return error(409, 10409);
    if (parts[2] === 'log') return ok([{ hash: [...repo.commits].at(-1) }]);
    if (parts[2] === 'commit')
      // Cloudflare answers a missing commit with its generic not-found code, as for a repo.
      return repo.commits.has(parts[3] ?? '') ? ok({ hash: parts[3] }) : error(404, 10200);
    if (parts[2] === 'file') {
      const ref = parsed.searchParams.get('ref') ?? '';
      const path = parsed.searchParams.get('path') ?? '';
      state.fileReads.push(path);
      const text = repo.commits.has(ref) ? repo.files.get(path) : undefined;
      return text === undefined ? error(404, 10202) : new Response(text);
    }
    return error(404, 7003);
  }
  return {
    state,
    handles: (url: string) =>
      url.startsWith('https://api.cloudflare.com/') && url.includes('/artifacts/'),
    handle,
    /** A repo whose import finished, holding these commits with the installer protocol files. */
    ready(name: string, commits: string[], protocol: string) {
      const files = new Map([
        ['scripts/deploy/installer-protocol.json', protocol],
        ['scripts/deploy/installer-builder-bootstrap.sh', '#!/bin/sh'],
        ['scripts/deploy/installer-engine-cli.ts', '// engine'],
      ]);
      state.repos.set(name, { importing: false, commits: new Set(commits), files });
    },
  };
}
