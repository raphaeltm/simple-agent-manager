const commandProperties = {
  name: { type: 'string' as const },
  argv: { type: 'array' as const, items: { type: 'string' as const } },
  setupArgv: { type: 'array' as const, items: { type: 'string' as const } },
  requires: { type: 'array' as const, items: { type: 'string' as const } },
  timeoutMs: { type: 'integer' as const, minimum: 1 },
  secretName: { type: 'string' as const },
};
const id = {
  type: 'object' as const,
  properties: { runId: { type: 'string' as const } },
  required: ['runId'],
  additionalProperties: false,
};
export const APPROVED_COMMAND_TOOLS = [
  {
    name: 'approved_commands_list',
    description:
      'List this chat’s approved/pending commands, exact definitions, latest results and prerequisite blockers. Use status with a runId for a run’s output. Every command needs owner approval. Keys are revision-only and never available to exec_with_secrets.',
    inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
  },
  {
    name: 'approved_commands_status',
    description:
      'Reconcile the original command run with the VM and return its result and output. Never blindly rerun an unknown outcome. Completed clean passes survive sleep under the same grant and commit.',
    inputSchema: id,
  },
  {
    name: 'approved_commands_propose',
    description:
      'Propose an immutable command revision for owner review in this chat. No self approval. All commands run argv from the project root and exit zero means success. Setup runs without the reserved key. secretName needs prerequisites; owner supplies its value securely. The key is available only as SAM_COMMAND_SECRET. Runs that launch return the end of stdout then stderr, with the exact key value redacted (redacted), other text that looks like a credential, or follows a word such as "password:", masked (patternRedacted) and a truncated flag. SAM keeps this output and project members can read it. A partial, encoded or altered key, data fetched with the key, and files are not protected: do not print or write them.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        commands: {
          type: 'array' as const,
          items: {
            type: 'object' as const,
            properties: commandProperties,
            required: ['name', 'argv', 'requires', 'timeoutMs'],
            additionalProperties: false,
          },
        },
      },
      required: ['commands'],
      additionalProperties: false,
    },
  },
  {
    name: 'approved_commands_run',
    description:
      'Request exactly one approved command by name. Reuse requestId for transport retries; changed requests conflict. No argv/env/cwd/key overrides. Returns a durable run promptly; poll status. A failed rerun supersedes the old pass. Success never starts another command.',
    inputSchema: {
      type: 'object' as const,
      properties: { name: { type: 'string' as const }, requestId: { type: 'string' as const } },
      required: ['name', 'requestId'],
      additionalProperties: false,
    },
  },
  {
    name: 'approved_commands_cancel',
    description:
      'Cancel the original run. An unconfirmed stop still blocks new commands; poll status. No late completion can earn a pass after cancellation.',
    inputSchema: id,
  },
];
