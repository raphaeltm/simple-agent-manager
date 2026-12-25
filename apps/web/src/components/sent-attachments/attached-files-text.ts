import { ATTACHED_FILES_SECTION_START } from '@simple-agent-manager/shared';

/**
 * The agent's copy of a message with files ends in a generated list of workspace paths
 * (`buildVisibleInitialPrompt`, `apps/api/src/services/agent-bootstrap-prompt.ts`). A person
 * sees the files as cards instead, so the list is cut from what they read.
 *
 * Only the generated list is cut. A first message is stored as the person typed it, with no
 * list, and their own text may carry an "Attached Files" heading: that stays.
 */
export function withoutAttachedFilesList(content: string, hasAttachments: boolean): string {
  if (!hasAttachments) return content;
  // The list is appended last, so the last match is the generated one.
  const cut = content.lastIndexOf(ATTACHED_FILES_SECTION_START);
  return cut >= 0 ? content.slice(0, cut) : content;
}
