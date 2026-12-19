import { readFileSync } from 'node:fs';

export const supportedProtocol = JSON.parse(
  readFileSync(new URL('../../../scripts/deploy/installer-protocol.json', import.meta.url), 'utf8')
) as Record<string, unknown>;
export async function supportedSourceFetch(
  input: string | URL | Request,
  init?: RequestInit
): Promise<Response> {
  const url = String(input);
  if (url.includes('/compare/'))
    return Response.json({ status: 'ahead', ahead_by: 1, behind_by: 0, commits: [] });
  if (url.endsWith('/scripts/deploy/installer-protocol.json'))
    return Response.json(supportedProtocol);
  if (url.startsWith('https://raw.githubusercontent.com/') && init?.method === 'HEAD')
    return new Response(null, { status: 200 });
  throw new Error('Unexpected public source request');
}

function pkt(text: string): string {
  return (new TextEncoder().encode(text).byteLength + 4).toString(16).padStart(4, '0') + text;
}
/**
 * GitHub's protocol v2 ls-refs answer for release tags (github-read.ts `latestRelease`). Each
 * tag is annotated: the listed object is a tag object, its `peeled:` value the commit.
 */
export function lsRefsResponse(tags: Record<string, string>): Response {
  const lines = Object.entries(tags).map(([tag, commit]) =>
    pkt(`${'a'.repeat(40)} refs/tags/${tag} peeled:${commit}\n`)
  );
  return new Response(lines.join('') + '0000', {
    headers: { 'Content-Type': 'application/x-git-upload-pack-result' },
  });
}
/** Answers the release lookup with one release, `v2026.12.11` at `commit`. */
export function releaseAt(url: string, commit: string): Response | undefined {
  return url.endsWith('.git/git-upload-pack')
    ? lsRefsResponse({ 'v2026.12.10': 'b'.repeat(40), 'v2026.12.11': commit })
    : undefined;
}
