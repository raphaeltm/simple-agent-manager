/** Parts of `update_idea` (`./idea-core.ts`): a progress note, and the plan-content append. */
import { OperationError } from './errors';
import type { IdeaUpdateInput, IdeaUpdateResult } from './idea-core';
import { addIdeaUpdate, validateIdeaUpdateNote } from './idea-update-core';
import { sanitizeUserInput } from './sanitize-user-input';
import type { OperationContext } from './types';

/** A note is posted on its own; returns null when the update carries no note. */
export async function prepareIdeaNoteUpdate(
  ctx: OperationContext,
  input: IdeaUpdateInput,
  ideaId: string
): Promise<(() => Promise<IdeaUpdateResult>) | null> {
  if (input.quote !== undefined && input.note === undefined)
    throw new OperationError('invalid_input', 'quote requires note');
  if (input.note === undefined) return null;
  const note = input.note;
  if (
    input.title !== undefined ||
    input.content !== undefined ||
    input.priority !== undefined ||
    input.status !== undefined
  )
    throw new OperationError(
      'invalid_input',
      'Post a note separately from editing the current plan'
    );
  await validateIdeaUpdateNote(ctx, note, input.quote);
  return async () => {
    const { update } = await addIdeaUpdate(ctx, {
      projectId: input.projectId,
      ideaId,
      body: note,
      quote: input.quote,
    });
    return { updated: true, ideaId, updatedFields: [], note: update };
  };
}

/** Reject rather than acknowledge a write that loses caller content. Length uses JS UTF-16 units. */
export function validateIdeaTextLength(
  value: string,
  maxLength: number,
  field: 'title' | 'content'
): void {
  if (value.length > maxLength)
    throw new OperationError(
      'invalid_input',
      `Idea ${field} exceeds the ${maxLength} character limit (${value.length} characters). Nothing was saved. ` +
        (field === 'content'
          ? 'Shorten the plan or post a note instead (update with note, without content).'
          : 'Shorten the title and retry.')
    );
}

/** Adds the SQL that replaces or appends to the idea's plan content. */
export function appendIdeaContentUpdate(
  input: IdeaUpdateInput,
  maxLength: number,
  existingContent: string | null,
  updates: string[],
  bindValues: unknown[]
): void {
  if (typeof input.content !== 'string') return;
  const content = sanitizeUserInput(input.content);
  validateIdeaTextLength(content, maxLength, 'content');
  if (input.append !== false) {
    validateIdeaTextLength(
      existingContent === null ? content : existingContent + '\n\n' + content,
      maxLength,
      'content'
    );
    updates.push(
      'description = CASE WHEN description IS NULL THEN ? ELSE description || char(10) || char(10) || ? END'
    );
    bindValues.push(content, content);
  } else {
    updates.push('description = ?');
    bindValues.push(content);
  }
}
