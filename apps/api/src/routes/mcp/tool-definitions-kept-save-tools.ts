/** Definition of the tool that recovers a save kept after a failed restore (`kept-save-tools.ts`). */
export const KEPT_SAVE_TOOLS = [
  {
    name: 'recover_saved_files',
    description:
      'Get back files from this chat that SAM could not restore when it woke. Without saveId: list the saves kept for this chat. ' +
      'With saveId: copy that save next to your checkout and return the command that unpacks it into a separate folder. ' +
      'Your checkout is not changed. If the answer has nextPart, call again with it.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        saveId: { type: 'string', description: 'A saveId from the list or from the chat' },
        part: { type: 'number', description: 'nextPart from the previous answer (default 0)' },
      },
      additionalProperties: false,
    },
  },
] as const;
