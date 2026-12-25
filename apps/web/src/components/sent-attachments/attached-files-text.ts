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

/** A cut-off message once what is left of its generated list is taken away. */
export interface CutOffText {
  text: string;
  /**
   * True when the list was all that the cut took: what is left of it names files sent with
   * this message, so the person's own words are all there.
   */
  complete: boolean;
}

/** One line of the generated list for a file, up to the end of its path. */
function listedPath(file: ListedAttachment): string {
  return `${LISTED_FILE_START}${file.uploadId ? `${file.uploadId}/` : ''}${file.filename}\``;
}

/**
 * The same cut for a message whose end was cut off (an inbox item's Context returns only the
 * start of a long message), where the cut may have landed inside the generated list. The list
 * goes only when what is left of it could only be the start of a generated one: the heading (or
 * the start of it, from its title on), whole file lines, then part of a file line or part of the
 * closing sentence.
 *
 * A person can paste an earlier message's list into their own text, so the shape alone does not
 * say whose it is. Every path that can be read must be the path of a file sent with this
 * message, or the text stays as it is. Where no path can be read yet (the cut landed in the
 * heading, or before the end of the first path), what is left goes but the message is still
 * reported as cut.
 */
export function withoutCutOffAttachedFilesList(
  content: string,
  attachments: readonly ListedAttachment[] | null | undefined
): CutOffText {
  const untouched: CutOffText = { text: content, complete: false };
  if (!attachments?.length) return untouched;
  const cut = content.lastIndexOf(ATTACHED_FILES_SECTION_START);
  if (cut < 0) {
    // The cut may have landed inside the heading.
    const from = content.lastIndexOf(HEADING_START);
    return from >= 0 && ATTACHED_FILES_SECTION_START.startsWith(content.slice(from))
      ? { text: content.slice(0, from), complete: false }
      : untouched;
  }
  const paths = attachments.map(listedPath);
  const lines = content.slice(cut + ATTACHED_FILES_SECTION_START.length).split('\n');
  let whole = 0;
  while (whole < lines.length - 1 && LISTED_FILE.test(lines[whole] ?? '')) whole += 1;
  const sentWithThisMessage = lines
    .slice(0, whole)
    .every((line) => paths.some((path) => line.startsWith(`${path} (`)));
  if (!sentWithThisMessage) return untouched;
  const withoutList = content.slice(0, cut);
  const rest = lines.slice(whole).join('\n');
  if (whole > 0 && ATTACHED_FILES_SECTION_END.startsWith(rest)) {
    return { text: withoutList, complete: true };
  }
  if (LISTED_FILE_START.startsWith(rest)) return { text: withoutList, complete: whole > 0 };
  if (!PART_OF_LISTED_FILE.test(rest)) return untouched;
  // Part of a file line: what can be read of its path must be the path of a file sent.
  const named = paths.some((path) => rest.startsWith(path));
  if (!named && !paths.some((path) => path.startsWith(rest))) return untouched;
  return { text: withoutList, complete: whole > 0 || named };
}
