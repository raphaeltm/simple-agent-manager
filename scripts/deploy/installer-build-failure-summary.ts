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

function updateReportedStep(steps: Map<string, string>, stage: string, fields: string[]): void {
  // Tokenize once instead of letting adjacent optional whitespace/timestamp
  // expressions backtrack over the same input. Matched text stays private.
  const commandIndex = /^\d+(?:\.\d+)?$/.test(fields[0] ?? '') ? 1 : 0;
  if (fields[commandIndex] !== '+') return;
  const command = fields.slice(commandIndex + 1).join(' ');
  const step = PUBLIC_BUILD_STEPS.find(([pattern]) => pattern.test(command))?.[1];
  if (step) steps.set(stage, step);
  else steps.delete(stage);
}

/**
 * Recover fixed metadata before a Dockerfile wrapper displaces the error from the
 * ordinary tail. The caller supplies its existing bounded recent-output buffer.
 * A reported step is context, not a root-cause diagnosis. Missing traces stay unknown.
 */
export function containerBuildFailureSummary(text: string): string | undefined {
  const steps = new Map<string, string>();
  for (const line of stripVTControlCharacters(text).split('\n')) {
    const [stage, ...fields] = line.trim().split(/\s+/);
    if (!/^#\d+$/.test(stage)) continue;
    if (fields[0]?.startsWith('[')) steps.delete(stage);

    updateReportedStep(steps, stage, fields);

    const failure = /^#(\d+)\s+ERROR:.*\bexit code:\s*(\d{1,3})\b/.exec(line);
    if (!failure) continue;
    const exitCode = Number(failure[2]);
    if (exitCode < 1 || exitCode > 255) continue;
    const step = steps.get(stage) ?? 'unavailable';
    return `Container build diagnostic: last reported step=${step}; shell exit=${exitCode}.`;
  }
  return undefined;
}
