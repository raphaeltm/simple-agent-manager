/**
 * The agent's copy of a message with files ends in a generated `## Attached Files` list of
 * workspace paths (`buildVisibleInitialPrompt`, `apps/api/src/services/agent-bootstrap-prompt.ts`).
 * A person sees the files as cards instead, so the list is cut from what they read.
 */
const ATTACHED_FILES_MARKER = '\n\n## Attached Files\n';

/** The message as the person wrote it. Unchanged when it carried no files. */
export function withoutAttachedFilesList(content: string, hasAttachments: boolean): string {
  if (!hasAttachments) return content;
  // The section is appended last, so the last marker is the generated one; the person's own
  // text may contain the same heading.
  const cut = content.lastIndexOf(ATTACHED_FILES_MARKER);
  return cut >= 0 ? content.slice(0, cut) : content;
}
