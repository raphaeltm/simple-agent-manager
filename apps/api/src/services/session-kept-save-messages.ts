/**
 * What SAM tells the person, and the fresh agent, after a wake could not restore a chat's save.
 *
 * Each sentence claims only what `keepSaveAfterFailedRestore` established (policy 2adacc8f). The chat
 * shows a system message as one row whose headline is the first line; the rest is behind it, as
 * preformatted text. So the first line says what happened, until when the save is kept and what to
 * do. Nothing here contains storage keys or addresses: the save is identified by its ID, which works
 * only in its own chat.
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

/** The notice's first line when the save is kept. */
function keptHeadline(save: KeptSave): string {
  let missing = 'Saved files were not restored.';
  if (save.homeRestored === null || save.repositoryRestored === null) {
    missing = 'Some saved files may not have been restored.';
  } else if (
    (save.homeR2Key !== null && save.homeRestored) ||
    (save.wipR2Key !== null && save.repositoryRestored)
  ) {
    missing = 'Some saved files were not restored.';
  }
  return `${missing} That save is kept until ${keptUntil(save)}: ask the agent here to recover the saved files.`;
}

/** Which saved files storage no longer has; null when it has them all. */
export function lostFilesSentence(lost: SavedParts): string | null {
  if (!lost.home && !lost.repository) return null;
  let what = 'repository changes saved at the last sleep are';
  if (lost.home && lost.repository) {
    what = 'files saved at the last sleep are';
  } else if (lost.home) {
    what = 'home folder saved at the last sleep is';
  }
  return `The ${what} no longer in SAM's storage and cannot be recovered.`;
}

/** The chat notice for a wake that starts a fresh agent after its restore failed. */
export function failedRestoreNotice(report: FailedRestoreReport): string {
  switch (report.kind) {
    case 'files_restored':
      return `SAM restored the files saved at the last sleep, but could not resume the agent's own session. ${FRESH_START}`;
    case 'commit_not_restored': {
      const commit = report.baseCommit ? ` (${report.baseCommit.slice(0, 12)})` : '';
      return `SAM could not put the repository back on the commit it was on at the last sleep${commit}. That save held no unpushed or uncommitted repository changes. ${FRESH_START}`;
    }
    case 'nothing_saved':
      return `The last sleep saved no files for this conversation, so SAM had none to restore. Files that existed only in the previous workspace are gone. ${FRESH_START}`;
    case 'files_lost':
      return `${lostFilesSentence(report.lost)} ${FRESH_START}`;
    case 'limit_reached':
      return [
        `Saved files were not restored, and this save will be deleted at the next completed sleep. This conversation already keeps ${report.limit} earlier saves, which is the limit.`,
        'The earlier saves can still be recovered: ask the agent here to recover the saved files.',
        FRESH_START,
      ].join('\n\n');
    case 'kept':
      return [
        keptHeadline(report.save),
        `${missingFilesSentence(report.save)} Recovered files go into a separate folder, so newer work is not overwritten.`,
        lostFilesSentence(report.lost),
        FRESH_START,
      ]
        .filter(Boolean)
        .join('\n\n');
  }
}

/** Tell the fresh agent about missing files even when this particular save is unrecoverable. */
export function failedRestoreAgentInstructions(report: FailedRestoreReport): string | null {
  if (report.kind === 'limit_reached') {
    return `Not all files from this chat's last sleep were restored. Earlier saves can be recovered with \`${RECOVER_SAVED_FILES_TOOL}\`; call it without a saveId to list them.`;
  }
  if (report.kind === 'files_restored') return null;
  if (report.kind !== 'kept') {
    return [
      failedRestoreNotice(report),
      `Call \`${RECOVER_SAVED_FILES_TOOL}\` without a saveId to check for earlier retained saves before redoing work. It cannot recover files that were never saved or are no longer in storage. Do not claim that missing files have been restored.`,
    ].join('\n\n');
  }
  return [
    `Files from this chat's last sleep are missing from this workspace. ${missingFilesSentence(report.save)}`,
    `The save is kept until ${keptUntil(report.save)} with saveId \`${report.save.id}\`. Call \`${RECOVER_SAVED_FILES_TOOL}\` with that saveId to put it in a separate folder; it does not change your checkout. Recover it before you redo or continue work that depended on those files, or when the person asks. Then compare it with the checkout, bring over what is still needed, and tell the person what you recovered. Do not say the files were restored until you have done that.`,
    lostFilesSentence(report.lost),
  ]
    .filter(Boolean)
    .join('\n\n');
}
