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

/** How every line of the generated list begins. */
const LISTED_FILE_START = '- `/workspaces/.private/';

/** One line of the generated list as a cut leaves it: from its start to anywhere inside it. */
const PART_OF_LISTED_FILE = /^- `\/workspaces\/\.private\/[^`\n]*(?:`(?: (?:\([^\n]*)?)?)?$/;

/** The least of the heading that is taken for the generated one when the cut landed inside it. */
const HEADING_START = '\n\n## Attached Files';

/**
 * The same cut for a message whose end was cut off (an inbox item's Context returns only the
 * start of a long message), where the cut may have landed inside the generated list. The list
 * goes only when what is left of it could only be the start of a generated one: the heading (or
 * the start of it, from its title on), whole file lines, then part of a file line or part of the
 * closing sentence.
 */
export function withoutCutOffAttachedFilesList(
  content: string,
  attachments: readonly ListedAttachment[] | null | undefined
): string {
  if (!attachments?.length) return content;
  const cut = content.lastIndexOf(ATTACHED_FILES_SECTION_START);
  if (cut < 0) {
    // The cut may have landed inside the heading.
    const from = content.lastIndexOf(HEADING_START);
    return from >= 0 && ATTACHED_FILES_SECTION_START.startsWith(content.slice(from))
      ? content.slice(0, from)
      : content;
  }
  const lines = content.slice(cut + ATTACHED_FILES_SECTION_START.length).split('\n');
  let whole = 0;
  while (whole < lines.length - 1 && LISTED_FILE.test(lines[whole] ?? '')) whole += 1;
  const rest = lines.slice(whole).join('\n');
  const partOfAFileLine = LISTED_FILE_START.startsWith(rest) || PART_OF_LISTED_FILE.test(rest);
  const partOfTheEnding = whole > 0 && ATTACHED_FILES_SECTION_END.startsWith(rest);
  return partOfAFileLine || partOfTheEnding ? content.slice(0, cut) : content;
}
