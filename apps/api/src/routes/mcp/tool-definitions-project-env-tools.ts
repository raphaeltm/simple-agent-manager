import { PROJECT_ENV_GUIDANCE } from '@simple-agent-manager/operations';

const key = { type: 'string', description: 'Variable name, matching [A-Za-z_][A-Za-z0-9_]*' };
export const PROJECT_ENV_TOOLS = [
  {
    name: 'list_project_env_vars',
    description:
      'List project variable names, secret flags, and values only for non-secrets. ' +
      PROJECT_ENV_GUIDANCE,
    inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
  },
  {
    name: 'set_project_env_var',
    description: 'Set a non-secret project environment variable. ' + PROJECT_ENV_GUIDANCE,
    inputSchema: {
      type: 'object' as const,
      properties: {
        key,
        value: { type: 'string', description: 'A non-secret value' },
        isSecret: {
          type: 'boolean',
          enum: [false],
          description: 'Only false is allowed. Use request_secret or project settings for secrets.',
        },
      },
      required: ['key', 'value'],
      additionalProperties: false,
    },
  },
  {
    name: 'remove_project_env_var',
    description: 'Remove a non-secret project variable. ' + PROJECT_ENV_GUIDANCE,
    inputSchema: {
      type: 'object' as const,
      properties: { key },
      required: ['key'],
      additionalProperties: false,
    },
  },
];
