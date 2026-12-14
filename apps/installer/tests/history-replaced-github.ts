// A stand-in for GitHub's commit graph answers, modelled on what GitHub returns: compare of two
// commits in one history gives its status and counts, compare across unrelated histories and of
// an unknown commit answers 404 ("No common ancestor" / "Not Found"), and an unknown commit SHA on
// /commits answers 422. The 404 and 422 shapes were checked against api.github.com on public
// repositories with orphan branches (history-replaced.ts).
export interface GithubHistory {
  /** Each line of history, oldest first. Lines never share commits. */
  lines: string[][];
  /** The commit `main` points at. */
  main: string;
}

const COMPARE = /\/repos\/[^/]+\/[^/]+\/compare\/([a-z0-9]+)\.\.\.([a-z0-9]+)\?/;
const COMMIT = /\/repos\/[^/]+\/[^/]+\/commits\/([a-f0-9]{40})$/;

export function githubHistory(history: GithubHistory) {
  const asked: string[] = [];
  const place = (sha: string) => {
    const name = sha === 'main' ? history.main : sha;
    for (const [line, commits] of history.lines.entries()) {
      const index = commits.indexOf(name);
      if (index >= 0) return { line, index };
    }
    return undefined;
  };
  const answer = (url: string, init?: RequestInit): Response | undefined => {
    const compared = COMPARE.exec(url);
    if (compared) {
      asked.push((init?.method ?? 'GET') + ' compare ' + compared[1] + '...' + compared[2]);
      const base = place(compared[1]!),
        head = place(compared[2]!);
      if (!base || !head || base.line !== head.line)
        return Response.json({ message: 'No common ancestor' }, { status: 404 });
      const delta = head.index - base.index;
      return Response.json({
        status: delta > 0 ? 'ahead' : delta < 0 ? 'behind' : 'identical',
        ahead_by: Math.max(delta, 0),
        behind_by: Math.max(-delta, 0),
        commits: [],
      });
    }
    const commit = COMMIT.exec(url);
    if (commit) {
      asked.push((init?.method ?? 'GET') + ' commit ' + commit[1]);
      return place(commit[1]!)
        ? new Response(commit[1], { status: 200 })
        : Response.json({ message: 'No commit found for SHA' }, { status: 422 });
    }
    return undefined;
  };
  return { answer, asked };
}
