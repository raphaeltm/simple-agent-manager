import * as v from 'valibot';

import { authorizeProjectOperation } from './authorization';
import { OperationError } from './errors';
import { defineOperation } from './types';

export const PROJECT_ENV_EFFECT =
  'Applies to every chat in this project, for everyone, from its next agent start. Running agents keep their current environment. Profile and skill values with the same name override project values.';
export const PROJECT_ENV_GUIDANCE =
  'For non-secret project-wide settings only. ' +
  PROJECT_ENV_EFFECT +
  ' Do not use for values needed by only one profile; use profiles_write set_env_var instead. For secrets use request_secret or the project settings; never put secrets in tool arguments.';

const project = { projectId: v.string() };
const key = v.pipe(v.string(), v.minLength(1));
const setInput = v.object({
  ...project,
  key,
  value: v.string(),
  isSecret: v.optional(v.boolean()),
});
const removeInput = v.object({ ...project, key });

export const samProjectEnvList = defineOperation({
  name: 'sam_project_env_list',
  title: 'List project environment variables',
  description:
    'List project variable names, secret flags and only non-secret values. ' + PROJECT_ENV_GUIDANCE,
  kind: 'read',
  input: v.object(project),
  async run(ctx, input) {
    await authorizeProjectOperation(ctx, input.projectId, 'secret:read');
    return {
      envVars: await ctx.ports.projectEnv.list(input.projectId),
      effect: PROJECT_ENV_EFFECT,
    };
  },
});

export const samProjectEnvSet = defineOperation({
  name: 'sam_project_env_set',
  title: 'Set a non-secret project variable',
  description: 'Set or replace a non-secret project variable. ' + PROJECT_ENV_GUIDANCE,
  kind: 'write',
  input: setInput,
  async run(ctx, input) {
    await authorizeProjectOperation(ctx, input.projectId, 'secret:write');
    if (!v.is(setInput, input))
      throw new OperationError('invalid_input', 'key and value must be strings');
    if (input.isSecret)
      throw new OperationError(
        'invalid_input',
        'Use request_secret or the project settings for secrets.'
      );
    await ctx.ports.projectEnv.set(input.projectId, ctx.actor.userId, input.key, input.value);
    return { key: input.key.trim(), saved: true, effect: PROJECT_ENV_EFFECT };
  },
});

export const samProjectEnvRemove = defineOperation({
  name: 'sam_project_env_remove',
  title: 'Remove a non-secret project variable',
  description: 'Remove a non-secret project variable. ' + PROJECT_ENV_GUIDANCE,
  kind: 'destructive',
  input: removeInput,
  async run(ctx, input) {
    await authorizeProjectOperation(ctx, input.projectId, 'secret:write');
    if (!v.is(removeInput, input))
      throw new OperationError('invalid_input', 'key must be a string');
    await ctx.ports.projectEnv.remove(input.projectId, input.key);
    return { key: input.key.trim(), removed: true, effect: PROJECT_ENV_EFFECT };
  },
});

export const projectEnvOperations = [
  samProjectEnvList,
  samProjectEnvSet,
  samProjectEnvRemove,
] as const;
