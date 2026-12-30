/**
 * MCP tool definitions — workspace info, environment, CI, cost, and observability tools.
 */

export const WORKSPACE_TOOLS = [
  {
    name: 'list_dispatch_accounts',
    description:
      "List the launching user's own agent accounts and visible profiles for dispatch. Returns opaque account ids, name, agent type/provider, kind, active status, recorded usage windows and profile attachments. Never returns tokens or credential references. Pass an account id as dispatch_task.agentConfigurationId.",
    inputSchema: {
      type: 'object' as const,
      properties: { agentType: { type: 'string', description: 'Optional agent type filter.' } },
      additionalProperties: false,
    },
  },
  // ─── Workspace tools (unified from workspace-mcp) ──────────────────────
  {
    name: 'get_workspace_info',
    description:
      'Get consolidated workspace metadata: ID, node, project, branch, mode, VM size, URL, uptime. Use this for orientation at the start of a session.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_credential_status',
    description:
      'Check which credentials are available in the workspace (GitHub token, API key, OAuth token, MCP token). Returns presence/absence only — never actual values.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_credential_limits',
    description:
      'Read remaining provider usage for the credentials this project uses: Claude Pro/Max 5-hour and weekly windows, Codex (ChatGPT plan) 5-hour and weekly windows, OpenCode Go rolling/weekly/monthly windows, and API-key rate-limit headers seen through the SAM proxy. Values are the latest samples SAM observed while agents ran, not live quotes. Check this before dispatching heavy work; when a window is critical or rejected, pause new dispatches and schedule a wake for after `resetsAt` instead of running into the limit.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        scope: {
          type: 'string',
          enum: ['session', 'project'],
          description:
            "'session' (default): only the credential your own agent session is attributed to. 'project': every credential visible to you in this project (your own plus project- and platform-shared ones).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_network_info',
    description:
      'Get workspace network info: base domain, workspace URL, and all listening ports with their external URLs.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'expose_port',
    description:
      "Register a port and get a time-limited external URL. Use after starting a dev server. Present the URL to the user using markdown link syntax for readability: `[Open port {port}](url)`. The URL is valid for a limited time; call again for a fresh link if it expires. `listening` says whether something answers on the port. On a person's own Mac all chats share the ports, so it can be another chat's server.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        port: {
          type: 'number',
          description: 'Port number to expose (1-65535)',
        },
        label: {
          type: 'string',
          description: 'Optional human-readable label for the port (e.g., "Vite dev server")',
        },
      },
      required: ['port'],
      additionalProperties: false,
    },
  },
  {
    name: 'check_dns_status',
    description:
      'Check DNS propagation and TLS certificate validity for this workspace URL. Useful after workspace creation to verify accessibility.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'list_project_agents',
    description:
      'List all active agent sessions in this project (excluding yourself): queued, delegated, in-progress and sleeping tasks, with task IDs, titles, statuses, output branch (branch), workspace branch and output PR URL. Pass prHeadBranch and/or prUrl to list only the active tasks that own a pull request; a filtered response echoes the applied filter. Useful for multi-agent coordination.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        prHeadBranch: {
          type: 'string',
          description:
            "A pull request's head branch. Returns only active tasks whose output branch or workspace branch is this branch.",
        },
        prUrl: {
          type: 'string',
          description:
            "A pull request's URL (https://github.com/<owner>/<repo>/pull/<number>). Returns only active tasks whose output PR URL is this URL or whose description cites it, or whose explicit PR associations include this exact URL. Held associations are ownership evidence only and never authorize release. With prHeadBranch, a task matching either is returned.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_peer_agent_output',
    description:
      'Retrieve the result/summary from a sibling task agent by task ID. Use this to check what another agent accomplished.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'string',
          description: 'Task ID of the peer agent to query',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_task_dependencies',
    description:
      'Get the upstream/downstream task dependency graph for the current task. Shows parent, children, and sibling tasks with their statuses.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_workspace_diff_summary',
    description:
      'Get all changes since workspace creation: files changed, new, deleted, commit count, diff stats, and untracked files.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'report_environment_issue',
    description:
      'Store an environment report in the admin error dashboard (no automatic incident triage). Use for workspace problems (network, credentials, disk, performance). Returns reported only after storage is verified, otherwise report_failed. Description and diagnostics are redacted and bounded; omit secrets.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        category: {
          type: 'string',
          description: 'Issue category (e.g., "network", "credentials", "disk", "performance")',
        },
        severity: {
          type: 'string',
          description: 'Issue severity level',
          enum: ['low', 'medium', 'high', 'critical'],
        },
        description: {
          type: 'string',
          description: 'Detailed description of the issue',
        },
        diagnosticData: {
          type: 'object',
          description: 'Optional additional key-value diagnostic data',
        },
      },
      required: ['category', 'severity', 'description'],
      additionalProperties: false,
    },
  },
  // ─── Onboarding tools ──────────────────────────────────────────────────
  {
    name: 'get_repo_setup_guide',
    description:
      'Get a comprehensive guide for preparing this repository for SAM-aware agent workflows. ' +
      'Returns a detailed briefing covering SAM environment detection, MCP tools, workflow patterns, ' +
      'and step-by-step instructions for analyzing the repo and updating agent configuration files. ' +
      'Call this when onboarding a new repository to SAM.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
      additionalProperties: false,
    },
  },
];
