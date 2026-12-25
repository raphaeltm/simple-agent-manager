import {
  ATTACHED_FILES_SECTION_END,
  ATTACHED_FILES_SECTION_START,
} from '@simple-agent-manager/shared';

/** What the cut needs to know about a file sent with the message. */
export interface ListedAttachment {
  uploadId?: string;
  filename: string;
}

/** One line of the generated list: a workspace path, then the file's size and type. */
const LISTED_FILE = /^- `\/workspaces\/\.private\/[^`\n]+` \(\d+ bytes, [^\n]*\)$/;

/**
 * The agent's copy of a message with files ends in a generated list of workspace paths
 * (`buildVisibleInitialPrompt`, `apps/api/src/services/agent-bootstrap-prompt.ts`). A person
 * sees the files as cards instead, so the list is cut from what they read.
 *
 * Only the generated list is cut, and only when the text ends with exactly that: the heading,
 * one line per file, and the closing sentence, with one of the lines naming a file sent with
 * this message. A first message is stored as the person typed it, with no list, and their own
 * text may carry the same heading; anything that is not the generated section to its last
 * character stays, so no words of theirs can be cut with it.
 */
export function withoutAttachedFilesList(
  content: string,
  attachments: readonly ListedAttachment[] | null | undefined
): string {
  if (!attachments?.length) return content;
  // The list is appended last, so the last match is the generated one.
  const cut = content.lastIndexOf(ATTACHED_FILES_SECTION_START);
  if (cut < 0) return content;
  const section = content.slice(cut + ATTACHED_FILES_SECTION_START.length);
  // A stored message may have lost its final newline.
  const end = [ATTACHED_FILES_SECTION_END, ATTACHED_FILES_SECTION_END.trimEnd()].find((ending) =>
    section.endsWith(ending)
  );
  if (end === undefined) return content;
  const lines = section.slice(0, section.length - end.length).split('\n');
  // The list ends with a newline, so the last piece is empty.
  if (lines.pop() !== '' || lines.length === 0) return content;
  const generated =
    lines.every((line) => LISTED_FILE.test(line)) &&
    attachments.some((file) =>
      lines.some((line) =>
        line.startsWith(
          `- \`/workspaces/.private/${file.uploadId ? `${file.uploadId}/` : ''}${file.filename}\` (`
        )
      )
    );
  return generated ? content.slice(0, cut) : content;
}
