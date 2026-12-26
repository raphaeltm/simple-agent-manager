import type { McpToolHandler } from './tool-handler-table';
import { runWorkspaceOperation } from './workspace-operation-adapter';

export const handleListProjectEnvVars: McpToolHandler = (id, args, token, env) =>
  runWorkspaceOperation('list_project_env_vars', id, args, token, env);
export const handleSetProjectEnvVar: McpToolHandler = (id, args, token, env) =>
  runWorkspaceOperation('set_project_env_var', id, args, token, env);
export const handleRemoveProjectEnvVar: McpToolHandler = (id, args, token, env) =>
  runWorkspaceOperation('remove_project_env_var', id, args, token, env);
