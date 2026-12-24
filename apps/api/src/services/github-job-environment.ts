/**
 * The environment that gives one job GitHub access and nothing outside it.
 *
 * `packages/vm-agent/internal/server/github_job_environment_test.go` runs the real `gh` wrapper,
 * the real Instant shim and real git against `testdata/github_job_env.json`, which the unit test
 * for this module pins to what this function returns. Change them together.
 */
import type { WorkspaceRuntimeEnvVar } from '@simple-agent-manager/shared';

/** Names a request may not select or set itself when it asks for GitHub access. */
export const GITHUB_JOB_RESERVED_ENV_NAMES = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'SAM_GITHUB_TOKEN_BASIC',
  'SAM_GITHUB_TOKEN_INJECTED',
] as const;

/**
 * Bound to github.com, so git never hands this token to another host and the helper for the SAM
 * Git remote keeps working. The empty value first clears the helpers configured before it, which
 * would otherwise answer with the workspace's own token.
 *
 * This is the variable `git -c` itself sets. The numbered GIT_CONFIG_COUNT variables cannot be
 * used: a VM container already sets SAM's own helper through them, the API cannot see that, and
 * reusing an index would replace it. No value may contain a single quote.
 */
const GITHUB_GIT_CONFIG = [
  'credential.https://github.com.helper=',
  'credential.https://github.com.helper=!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f', // NOSONAR - git's credential protocol key; the value is a variable
]
  .map((setting) => `'${setting}'`)
  .join(' ');

export interface GitHubJobEnvironment {
  /** Injected as selected secrets, so the VM agent redacts each value from the job's output. */
  secrets: WorkspaceRuntimeEnvVar[];
  env: Record<string, string>;
}

/** `gitConfigParameters` is what the job already sets there, if anything; these settings follow it. */
export function buildGitHubJobEnvironment(
  token: string,
  gitConfigParameters?: string
): GitHubJobEnvironment {
  return {
    secrets: [
      { key: 'GH_TOKEN', value: token, isSecret: true },
      { key: 'GITHUB_TOKEN', value: token, isSecret: true },
      // Present only so it is redacted: git and curl print the token in this form when verbose.
      { key: 'SAM_GITHUB_TOKEN_BASIC', value: btoa(`x-access-token:${token}`), isSecret: true },
    ],
    env: {
      // Tells the Instant `gh` shim to use this token instead of asking for the workspace's own.
      // A container started before the shim knew this keeps giving `gh` the workspace's token, as
      // it does outside a job, until it restarts on the current image.
      SAM_GITHUB_TOKEN_INJECTED: '1',
      GIT_CONFIG_PARAMETERS: [gitConfigParameters, GITHUB_GIT_CONFIG].filter(Boolean).join(' '),
    },
  };
}
