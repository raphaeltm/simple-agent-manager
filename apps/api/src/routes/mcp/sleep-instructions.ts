/**
 * What `get_instructions` tells every agent about sleep. An agent otherwise has no way to know
 * that its machine is replaced while it is idle, or which of its files come back.
 *
 * It describes what the VM agent saves (`packages/vm-agent/internal/server/session_snapshot_home_plan.go`;
 * `snapshotKeepDir` there is the folder named here) and is loaded into every session of every
 * project, so it stays one short paragraph and names no project's own conventions.
 */
import type { Env } from '../../env';
import { resolveSessionSnapshotLimits } from '../../services/session-snapshot-limits';

export const SLEEP_KEEP_FOLDER = '~/keep';

export async function buildSleepInstruction(env: Env): Promise<string> {
  const { totalBudgetBytes, ttlDays, ttlDaysKnown } = await resolveSessionSnapshotLimits(env);
  // An unread retention is the longest a save may be kept, not a promise to make to an agent.
  const kept = ttlDaysKnown ? `A save is kept for ${ttlDays} days` : 'A save is not kept for ever';
  const limitMb = Math.floor(totalBudgetBytes / (1024 * 1024));
  return (
    'When this chat is idle, SAM can put it to sleep: it saves your files, deletes this machine, and restores them on a new one when you are needed again. ' +
    `These come back: this conversation and your repository work, including uncommitted and untracked files. Then, as far as they fit: the folder \`${SLEEP_KEEP_FOLDER}\`, files attached to the chat, and the rest of your home folder. ` +
    'These do not: files Git ignores, everything else outside the repository and your home folder (such as /tmp or a second checkout), tool caches, installed packages, and running processes. ' +
    `Put work files you will need later in \`${SLEEP_KEEP_FOLDER}\` (create it if it is missing), but no credentials and nothing large that you can download again: one save holds about ${limitMb} MB after compression. ` +
    'Very large new files in the repository can also be left out. If something important does not fit, SAM may ask you once, before the sleep, what to keep. ' +
    `${kept}, so push finished work to Git, and use the SAM Library for files needed longer.`
  );
}
