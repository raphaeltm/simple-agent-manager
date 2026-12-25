/**
 * What SAM tells the person, and the fresh agent, after a wake could not restore a chat's save.
 *
 * Each sentence claims only what `keepSaveAfterFailedRestore` established (policy 2adacc8f). System
 * messages render as preformatted text in the chat, so these are plain text. They never contain
 * storage keys or addresses: the save is identified by its ID, which works only in its own chat.
 */
import type { FailedRestoreReport, KeptSave, SavedParts } from './session-kept-saves';

export const RECOVER_SAVED_FILES_TOOL = 'recover_saved_files';

const FRESH_START =
  'The agent is starting fresh and will read the persisted transcript before continuing.';

/** `1 January 2027 at 20:17 UTC`: the same text for every reader and on every retry. */
export function keptUntil(save: Pick<KeptSave, 'expiresAt'>): string {
  const date = new Date(save.expiresAt);
  const day = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(date);
  const time = new Intl.DateTimeFormat('en-GB', { timeStyle: 'short', timeZone: 'UTC' }).format(
    date
  );
  return `${day} at ${time} UTC`;
}

/** Which saved files the wake did not bring back. */
export function missingFilesSentence(
  save: Pick<KeptSave, 'homeR2Key' | 'wipR2Key' | 'homeRestored' | 'repositoryRestored'>
): string {
  if (save.homeRestored === null || save.repositoryRestored === null) {
    return 'SAM could not confirm that all of the files saved at the last sleep came back.';
  }
  const homeMissing = save.homeR2Key !== null && !save.homeRestored;
  const repositoryMissing = save.wipR2Key !== null && !save.repositoryRestored;
  if (homeMissing && repositoryMissing) {
    return 'SAM could not restore the files saved at the last sleep. Unpushed commits and uncommitted changes in the repository are missing, and so is some or all of the home folder.';
  }
  if (repositoryMissing) {
    return `SAM could not restore the repository changes saved at the last sleep. Unpushed commits and uncommitted changes are missing.${save.homeR2Key ? ' The home folder was restored.' : ''}`;
  }
  return `SAM could not restore all of the home folder saved at the last sleep. ${
    save.wipR2Key
      ? 'The repository changes were restored.'
      : 'That save held no unpushed or uncommitted repository changes.'
  }`;
}

/** Which saved files storage no longer has; null when it has them all. */
export function lostFilesSentence(lost: SavedParts): string | null {
  if (!lost.home && !lost.repository) return null;
  const what =
    lost.home && lost.repository
      ? 'files saved at the last sleep are'
      : lost.home
        ? 'home folder saved at the last sleep is'
        : 'repository changes saved at the last sleep are';
  return `The ${what} no longer in SAM's storage and cannot be recovered.`;
}

/** The chat notice for a wake that starts a fresh agent after its restore failed. */
export function failedRestoreNotice(report: FailedRestoreReport): string {
  switch (report.kind) {
    case 'files_restored':
      return `SAM restored the files saved at the last sleep, but could not resume the agent's own session. ${FRESH_START}`;
    case 'commit_not_restored':
      return `SAM could not put the repository back on the commit it was on at the last sleep${report.baseCommit ? ` (${report.baseCommit.slice(0, 12)})` : ''}. That save held no unpushed or uncommitted repository changes. ${FRESH_START}`;
    case 'nothing_saved':
      return `The last sleep saved no files for this conversation, so SAM had none to restore. Files that existed only in the previous workspace are gone. ${FRESH_START}`;
    case 'files_lost':
      return `${lostFilesSentence(report.lost)} ${FRESH_START}`;
    case 'limit_reached':
      return [
        'SAM could not restore all of the files saved at the last sleep.',
        `This conversation already keeps ${report.limit} earlier saves, which is the limit, so this one will be deleted at the next completed sleep. The earlier saves can still be recovered: ask the agent here to recover the saved files.`,
        FRESH_START,
      ].join('\n\n');
    case 'kept':
      return [
        missingFilesSentence(report.save),
        `That save is kept until ${keptUntil(report.save)}. To get the files back, ask the agent here to recover the saved files. They go into a separate folder, so newer work is not overwritten.`,
        lostFilesSentence(report.lost),
        FRESH_START,
      ]
        .filter(Boolean)
        .join('\n\n');
  }
}

/** Extra instructions for the fresh agent; null when there is nothing it can recover. */
export function failedRestoreAgentInstructions(report: FailedRestoreReport): string | null {
  if (report.kind === 'limit_reached') {
    return `Not all files from this chat's last sleep were restored. Earlier saves can be recovered with \`${RECOVER_SAVED_FILES_TOOL}\`; call it without a saveId to list them.`;
  }
  if (report.kind !== 'kept') return null;
  return [
    `Files from this chat's last sleep are missing from this workspace. ${missingFilesSentence(report.save)}`,
    `The save is kept until ${keptUntil(report.save)} with saveId \`${report.save.id}\`. Call \`${RECOVER_SAVED_FILES_TOOL}\` with that saveId to put it in a separate folder; it does not change your checkout. Recover it before you redo or continue work that depended on those files, or when the person asks. Then compare it with the checkout, bring over what is still needed, and tell the person what you recovered. Do not say the files were restored until you have done that.`,
    lostFilesSentence(report.lost),
  ]
    .filter(Boolean)
    .join('\n\n');
}
