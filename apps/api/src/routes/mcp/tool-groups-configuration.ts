import { PROJECT_ENV_GUIDANCE } from '@simple-agent-manager/operations';

import type { McpToolGroup } from './tool-groups';

export const PROFILE_SKILL_TOOL_GROUPS: readonly McpToolGroup[] = [
  {
    name: 'profiles_read',
    kind: 'read',
    summary: 'Read agent profiles and their environment variables.',
    methods: {
      list: { tool: 'list_agent_profiles', summary: 'profiles available in this project' },
      get: { tool: 'get_agent_profile', summary: 'one profile with every field' },
      env_vars: {
        tool: 'list_profile_env_vars',
        summary: "a profile's environment variables (secrets masked)",
      },
    },
  },
  {
    name: 'profiles_write',
    kind: 'write',
    destructive: true,
    summary: 'Create and change agent profiles and their environment variables.',
    methods: {
      create: { tool: 'create_agent_profile', summary: 'new profile' },
      update: { tool: 'update_agent_profile', summary: 'change only the fields you pass' },
      set_env_var: {
        tool: 'add_profile_env_var',
        summary: 'set a profile environment variable (overrides project variables)',
      },
      remove_env_var: {
        tool: 'remove_profile_env_var',
        summary: 'remove a profile environment variable',
      },
    },
  },
  {
    name: 'skills_read',
    kind: 'read',
    summary: 'Read project skills (reusable work configurations layered on a profile).',
    methods: {
      list: { tool: 'list_skills', summary: 'skills available in this project' },
      get: { tool: 'get_skill', summary: 'one skill with every field' },
    },
  },
  {
    name: 'skills_write',
    kind: 'write',
    destructive: true,
    summary: 'Create and change project skills.',
    methods: {
      create: {
        tool: 'create_skill',
        summary: 'new skill; only the fields it sets override the profile',
      },
      update: { tool: 'update_skill', summary: 'change only the fields you pass' },
    },
  },
];

export const PROJECT_ENV_TOOL_GROUPS: readonly McpToolGroup[] = [
  {
    name: 'project_env_read',
    kind: 'read',
    summary: 'Read project environment variables. ' + PROJECT_ENV_GUIDANCE,
    methods: {
      list: {
        tool: 'list_project_env_vars',
        summary: 'names, secret flags and only non-secret values',
      },
    },
  },
  {
    name: 'project_env_write',
    kind: 'write',
    destructive: true,
    summary: 'Set and remove non-secret project environment variables. ' + PROJECT_ENV_GUIDANCE,
    methods: {
      set: { tool: 'set_project_env_var', summary: 'set a non-secret value for the whole project' },
      remove: { tool: 'remove_project_env_var', summary: 'remove a non-secret project value' },
    },
  },
];
