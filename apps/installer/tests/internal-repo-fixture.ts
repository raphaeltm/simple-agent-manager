// A stateful stand-in for the Cloudflare Artifacts REST API (internal-repo.ts), shaped on
// the documented routes and the error codes observed on the staging account (2026-12-10,
// 2026-12-13): a missing repo answers 404 with code 10200, a token without the permission
// 403, and a new repo's log an empty list.
export interface FakeRepo {
  /** A linear history, oldest first (insertion order). */
  commits: Set<string>;
  files: Map<string, string>;
  /**
   * Whether the oldest commit is the root. Otherwise it names a parent the fake does not hold,
   * as a fixture of a few commits stands for a repo whose older history is not modelled.
   */
  complete?: boolean;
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
    creates: [] as Record<string, unknown>[],
    /** How Cloudflare answers a create, when it refuses (as its import answered 413/10402). */
    createRefusal: null as { status: number; code: number } | null,
    deletes: [] as string[],
    tokens: [] as FakeToken[],
    fileReads: [] as string[],
    /** The query of every log read, in order. */
    logReads: [] as string[],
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
    if (parts[0] === 'repos' && !parts[1] && method === 'POST') {
      const body = JSON.parse(String(init.body)) as { name: string };
      state.creates.push(body);
      if (state.createRefusal) return error(state.createRefusal.status, state.createRefusal.code);
      if (state.repos.has(body.name)) return error(409, 10409);
      state.repos.set(body.name, { commits: new Set(), files: new Map() });
      return Response.json(
        {
          success: true,
          errors: [],
          result: {
            id: 'repo',
            name: body.name,
            remote: 'x',
            token: 'art_v2_x_create-token-never-kept',
          },
        },
        { status: 201 }
      );
    }
    if (parts[0] !== 'repos' || !parts[1]) return error(404, 7003);
    const name = parts[1];
    const repo = state.repos.get(name);
    if (!repo) return error(404, 10200);
    if (parts.length === 2 && method === 'DELETE') {
      state.repos.delete(name);
      state.deletes.push(name);
      return ok({ id: 'repo' });
    }
    if (parts.length === 2) return ok({ id: 'repo', name, default_branch: 'main' });
    if (parts[2] === 'log') {
      state.logReads.push(parsed.search);
      // A branch name lists from the newest commit; a commit hash lists from that commit, and
      // an unknown hash lists nothing (as Cloudflare answers, observed 2026-12-13).
      const list = [...repo.commits];
      const ref = parsed.searchParams.get('ref') ?? 'main';
      const end = /^[a-f0-9]{40}$/.test(ref) ? list.indexOf(ref) : list.length - 1;
      const offset = Number(parsed.searchParams.get('offset') ?? 0);
      const limit = Number(parsed.searchParams.get('limit') ?? 50);
      return ok(
        (end < 0 ? [] : list.slice(0, end + 1).reverse())
          .slice(offset, offset + limit)
          .map((hash) => {
            const index = list.indexOf(hash);
            const parent = index > 0 ? list[index - 1] : repo.complete ? undefined : 'e'.repeat(40);
            return { hash, message: 'commit ' + index, parents: parent ? [parent] : [] };
          })
      );
    }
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
    /** A filled repo, holding these commits with the installer protocol files. */
    ready(name: string, commits: string[], protocol: string, complete = false) {
      const files = new Map([
        ['scripts/deploy/installer-protocol.json', protocol],
        ['scripts/deploy/installer-builder-bootstrap.sh', '#!/bin/sh'],
        ['scripts/deploy/installer-engine-cli.ts', '// engine'],
      ]);
      state.repos.set(name, { commits: new Set(commits), files, complete });
    },
  };
}
