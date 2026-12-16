import { stripVTControlCharacters } from 'node:util';

// Diagnostic labels only: never return matched command text, arguments or URLs.
const PUBLIC_BUILD_STEPS: readonly (readonly [RegExp, string])[] = [
  [/^apt-get update(?:\s|$)/, 'apt-update'],
  [/^apt-get install(?:\s|$)/, 'apt-install'],
  [/^(?:wget|curl)\b.*githubcli-archive-keyring\.gpg\b/, 'github-cli-key-download'],
  [/^npm install(?:\s|$)/, 'npm-install'],
  [/^node\b.*\/@anthropic-ai\/claude-code\/install\.cjs(?:\s|$)/, 'claude-postinstall'],
  [/^npm cache clean(?:\s|$)/, 'npm-cache-clean'],
];

/**
 * Recover fixed metadata before a Dockerfile wrapper displaces the error from the
 * ordinary tail. The caller supplies its existing bounded recent-output buffer.
 * A reported step is context, not a root-cause diagnosis. Missing traces stay unknown.
 */
export function containerBuildFailureSummary(text: string): string | undefined {
  const steps = new Map<string, string>();
  for (const line of stripVTControlCharacters(text).split('\n')) {
    const header = /^#(\d+)\s+\[/.exec(line);
    if (header) steps.delete(header[1]);

    // Separate timestamped and plain traces so whitespace cannot backtrack
    // through an optional timestamp branch.
    const trace =
      /^#(\d+)\s+\d+(?:\.\d+)?\s+\+\s+(.*)$/.exec(line) ?? /^#(\d+)\s+\+\s+(.*)$/.exec(line);
    if (trace) {
      const step = PUBLIC_BUILD_STEPS.find(([pattern]) => pattern.test(trace[2]))?.[1];
      if (step) steps.set(trace[1], step);
      else steps.delete(trace[1]);
    }

    const failure = /^#(\d+)\s+ERROR:.*\bexit code:\s*(\d{1,3})\b/.exec(line);
    if (!failure) continue;
    const exitCode = Number(failure[2]);
    if (exitCode < 1 || exitCode > 255) continue;
    const step = steps.get(failure[1]) ?? 'unavailable';
    return `Container build diagnostic: last reported step=${step}; shell exit=${exitCode}.`;
  }
  return undefined;
}
