import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Git itself follows at most five symbolic refs (SYMREF_MAXDEPTH in refs.c).
const MAX_SYMBOLIC_HOPS = 5;
const read = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

/**
 * The commit checked out in the repository containing `from`, or '' when there is none.
 * Reads Git's files instead of running `git`, so nothing is resolved through PATH.
 * Handles a detached HEAD, a branch (loose or packed ref, or a symbolic ref to one) and
 * linked worktrees.
 */
export function checkedOutCommit(from = fileURLToPath(new URL('.', import.meta.url))) {
  let directory = resolve(from);
  let dotGit = '';
  for (;;) {
    const candidate = join(directory, '.git');
    if (existsSync(candidate)) {
      dotGit = candidate;
      break;
    }
    const parent = dirname(directory);
    if (parent === directory) return '';
    directory = parent;
  }
  let gitDirectory = dotGit;
  if (!statSync(dotGit).isDirectory()) {
    // A linked worktree or submodule: ".git" is a file naming the real directory.
    const pointer = /^gitdir: (.+)$/m.exec(read(dotGit))?.[1]?.trim();
    if (!pointer) return '';
    gitDirectory = isAbsolute(pointer) ? pointer : resolve(directory, pointer);
  }
  const head = read(join(gitDirectory, 'HEAD')).trim();
  if (/^[a-f0-9]{40}$/.test(head)) return head;
  // Git allows many characters in a ref name (git check-ref-format), so the name is not
  // matched against a character list. It must stay under refs/ and may not climb out.
  const named = (value) => {
    const reference = /^ref: (refs\/\S+)$/.exec(value)?.[1];
    return reference && !reference.includes('..') && !reference.includes('\\') ? reference : '';
  };
  let reference = named(head);
  // Refs of a linked worktree live in the main repository's directory.
  const common = read(join(gitDirectory, 'commondir')).trim();
  const directories = common
    ? [gitDirectory, isAbsolute(common) ? common : resolve(gitDirectory, common)]
    : [gitDirectory];
  // A loose ref can itself name another ref (`git symbolic-ref refs/heads/alias
  // refs/heads/main`). Follow such a chain a few steps, as Git does, and give up on a
  // longer one or a cycle.
  for (let hop = 0; reference && hop < MAX_SYMBOLIC_HOPS; hop++) {
    let next = '';
    for (const candidate of directories) {
      const path = resolve(candidate, reference);
      if (!path.startsWith(join(candidate, 'refs') + sep)) return '';
      const loose = read(path).trim();
      if (/^[a-f0-9]{40}$/.test(loose)) return loose;
      next = named(loose);
      if (next) break;
    }
    if (!next) {
      for (const candidate of directories)
        for (const line of read(join(candidate, 'packed-refs')).split('\n')) {
          const [commit, name] = line.split(' ');
          if (name === reference && /^[a-f0-9]{40}$/.test(commit)) return commit;
        }
      return '';
    }
    reference = next;
  }
  return '';
}
