import {
  REQUIRED_OS_VALUES,
  WEBHOOK_FILTER_OPERATORS,
  WEBHOOK_SETUP_STATES,
  WEBHOOK_VERIFICATION_SCHEMES,
} from '@simple-agent-manager/shared';

import { cliWorkflowMutations, cliWorkflowPaths } from './cli-workflows';

// FILE SIZE EXCEPTION: Hand-maintained OpenAPI document literal with a byte-exact
// generated-artifact contract (openapi:check regenerates apps/api/openapi/sam-cli.openapi.json
// from this file and diffs it byte-for-byte; apps/api/tests/unit/openapi/sam-cli-openapi.test.ts
// asserts the same equality). Splitting the spec literal across modules adds import complexity
// and artifact-drift risk without a reviewability benefit. See .claude/rules/18-file-size-limits.md
export type SchemaObject = {
  type?: string | string[];
  format?: string;
  description?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  items?: SchemaObject | ReferenceObject;
  properties?: Record<string, SchemaObject | ReferenceObject>;
  required?: string[];
  additionalProperties?: boolean | SchemaObject | ReferenceObject;
  nullable?: boolean;
  deprecated?: boolean;
};

type ReferenceObject = {
  $ref: string;
  nullable?: boolean;
  deprecated?: boolean;
};

type MediaTypeObject = {
  schema: SchemaObject | ReferenceObject;
};

export type OperationObject = {
  operationId: string;
  summary: string;
  tags: string[];
  security?: Array<Record<string, string[]>>;
  parameters?: Array<{
    name: string;
    in: 'path' | 'query' | 'header';
    required?: boolean;
    schema: SchemaObject;
    description?: string;
  }>;
  requestBody?: {
    required: boolean;
    content: Record<string, MediaTypeObject>;
  };
  responses: Record<
    string,
    {
      description: string;
      content?: Record<string, MediaTypeObject>;
    }
  >;
};

export type OpenApiDocument = {
  openapi: string;
  info: {
    title: string;
    version: string;
    description: string;
  };
  servers?: Array<{ url: string; description: string }>;
  paths: Record<string, Partial<Record<'get' | 'post' | 'patch', OperationObject>>>;
  components: {
    securitySchemes: Record<string, { type: string; in: string; name: string }>;
    schemas: Record<string, SchemaObject>;
  };
};

const stringSchema = (description?: string): SchemaObject => ({
  type: 'string',
  ...(description ? { description } : {}),
});
const dateTimeSchema = (description?: string): SchemaObject => ({
  type: 'string',
  format: 'date-time',
  ...(description ? { description } : {}),
});
const integerSchema = (description?: string): SchemaObject => ({
  type: 'integer',
  ...(description ? { description } : {}),
});
const numberSchema = (description?: string): SchemaObject => ({
  type: 'number',
  ...(description ? { description } : {}),
});
const booleanSchema = (description?: string): SchemaObject => ({
  type: 'boolean',
  ...(description ? { description } : {}),
});
const nullable = (schema: SchemaObject | ReferenceObject): SchemaObject | ReferenceObject => ({
  ...schema,
  nullable: true,
});
const arrayOf = (items: SchemaObject | ReferenceObject): SchemaObject => ({ type: 'array', items });
const objectSchema = (
  properties: Record<string, SchemaObject | ReferenceObject>,
  required: string[] = [],
  additionalProperties: boolean | SchemaObject | ReferenceObject = false
): SchemaObject => ({ type: 'object', properties, required, additionalProperties });
const ref = (name: string): ReferenceObject => ({ $ref: `#/components/schemas/${name}` });

const json = (schema: SchemaObject | ReferenceObject): Record<string, MediaTypeObject> => ({
  'application/json': { schema },
});

const ok = (schema: SchemaObject | ReferenceObject, description = 'OK') => ({
  description,
  content: json(schema),
});

const bearerSecurity = [{ sessionCookie: [] }];
const pathParam = (name: string, description: string) => ({
  name,
  in: 'path' as const,
  required: true,
  schema: stringSchema(),
  description,
});
const queryParam = (name: string, schema: SchemaObject, description: string) => ({
  name,
  in: 'query' as const,
  schema,
  description,
});
const jsonBody = (schema: SchemaObject | ReferenceObject) => ({
  required: true,
  content: json(schema),
});

// Factory for authenticated GET path items. Collapses the repeated
// `get: { ... security: bearerSecurity ... }` boilerplate shared by every
// read endpoint into a single shape so the contract stays DRY.
const getOp = (
  operationId: string,
  summary: string,
  tags: string[],
  responses: OperationObject['responses'],
  parameters?: OperationObject['parameters']
): Partial<Record<'get' | 'post' | 'patch', OperationObject>> => ({
  get: {
    operationId,
    summary,
    tags,
    security: bearerSecurity,
    ...(parameters ? { parameters } : {}),
    responses,
  },
});

const projectId = pathParam('projectId', 'Project ID.');
const sessionId = pathParam('sessionId', 'Chat session ID.');
const taskId = pathParam('taskId', 'Task ID.');
const workspaceId = pathParam('id', 'Workspace ID.');

// Shared field sets extracted to reduce duplication between base and detail schemas
const projectBaseFields: Record<string, SchemaObject | ReferenceObject> = {
  id: stringSchema(),
  name: stringSchema(),
  repository: stringSchema(),
  repoProvider: stringSchema(),
  status: stringSchema(),
  defaultBranch: stringSchema(),
  lastActivityAt: nullable(dateTimeSchema()),
  activeSessionCount: integerSchema(),
  activeWorkspaceCount: integerSchema(),
};

const taskBaseFields: Record<string, SchemaObject | ReferenceObject> = {
  id: stringSchema(),
  projectId: stringSchema(),
  title: stringSchema(),
  description: stringSchema(),
  status: stringSchema(),
  priority: integerSchema(),
  executionStep: nullable(stringSchema()),
  taskMode: stringSchema(),
  outputBranch: nullable(stringSchema()),
  outputPrUrl: nullable(stringSchema()),
  outputSummary: nullable(stringSchema()),
  completionEvidence: nullable(objectSchema({}, [], true)),
  errorMessage: nullable(stringSchema()),
  finalizedAt: nullable(dateTimeSchema()),
  createdAt: dateTimeSchema(),
  updatedAt: dateTimeSchema(),
};

export const samCliOpenApiDocument: OpenApiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'SAM CLI REST API',
    version: '0.1.0',
    description: 'Generated contract for the REST API surface consumed by the SAM Go CLI.',
  },
  paths: {
    '/api/auth/token-login': {
      post: {
        operationId: 'exchangeApiToken',
        summary: 'Exchange a SAM API token for a session cookie.',
        tags: ['Auth'],
        requestBody: jsonBody(ref('TokenLoginRequest')),
        responses: {
          '200': ok(ref('TokenLoginResponse')),
          '400': ok(ref('ApiError'), 'Bad request'),
          '401': ok(ref('ApiError'), 'Unauthorized'),
        },
      },
    },
    '/api/auth/device/code': {
      post: {
        operationId: 'createDeviceCode',
        summary: 'Create a device authorization code for CLI login.',
        tags: ['Auth'],
        responses: {
          '200': ok(ref('DeviceCodeResponse')),
          '429': ok(ref('ApiError'), 'Rate limited'),
        },
      },
    },
    '/api/auth/device/token': {
      post: {
        operationId: 'exchangeDeviceCode',
        summary: 'Poll a device authorization code for a session cookie.',
        tags: ['Auth'],
        requestBody: jsonBody(ref('DeviceTokenRequest')),
        responses: {
          '200': ok(ref('TokenLoginResponse')),
          '410': ok(ref('ApiError'), 'Expired device code'),
          '428': ok(ref('ApiError'), 'Authorization pending'),
          '429': ok(ref('ApiError'), 'Rate limited'),
        },
      },
    },
    '/api/projects': getOp(
      'listProjects',
      'List projects visible to the authenticated user.',
      ['Projects'],
      { '200': ok(ref('ListProjectsResponse')) },
      [
        queryParam('limit', integerSchema(), 'Maximum number of projects to return.'),
        queryParam('cursor', stringSchema(), 'Pagination cursor.'),
      ]
    ),
    '/api/projects/{projectId}': getOp(
      'getProject',
      'Get project details.',
      ['Projects'],
      { '200': ok(ref('ProjectDetailResponse')), '404': ok(ref('ApiError'), 'Not found') },
      [projectId]
    ),
    '/api/projects/{projectId}/sessions': getOp(
      'listProjectSessions',
      'List chat sessions for a project.',
      ['Sessions'],
      { '200': ok(ref('ListSessionsResponse')) },
      [
        projectId,
        queryParam('status', stringSchema(), 'Optional session status filter.'),
        queryParam('scope', stringSchema(), 'my or all session scope.'),
        queryParam('limit', integerSchema(), 'Maximum number of sessions to return.'),
        queryParam('offset', integerSchema(), 'Offset for session pagination.'),
      ]
    ),
    '/api/projects/{projectId}/sessions/{sessionId}': getOp(
      'getProjectSession',
      'Get a chat session with messages.',
      ['Sessions'],
      { '200': ok(ref('SessionDetailResponse')), '404': ok(ref('ApiError'), 'Not found') },
      [
        projectId,
        sessionId,
        queryParam('limit', integerSchema(), 'Maximum number of messages to return.'),
        queryParam(
          'before',
          stringSchema(),
          'Exact JSON [createdAt, sequence, id] cursor or legacy timestamp.'
        ),
        queryParam('after', stringSchema(), 'Forward exact message cursor.'),
        queryParam('compact', stringSchema(), 'true/false; use false for full text.'),
      ]
    ),
    '/api/projects/{projectId}/tasks/submit': {
      post: {
        operationId: 'submitProjectTask',
        summary: 'Submit a task for agent execution.',
        tags: ['Tasks'],
        security: bearerSecurity,
        parameters: [
          projectId,
          {
            name: 'Idempotency-Key',
            in: 'header',
            schema: stringSchema(),
            description:
              'Stable actor/project/route-scoped intent key; reconcile unknown outcomes before retrying.',
          },
        ],
        requestBody: jsonBody(ref('SubmitTaskRequest')),
        responses: { '202': ok(ref('SubmitTaskResponse'), 'Accepted') },
      },
    },
    '/api/projects/{projectId}/tasks': getOp(
      'listProjectTasks',
      'List project tasks. The CLI currently uses status=draft for ideas.',
      ['Tasks'],
      { '200': ok(ref('ListTasksResponse')) },
      [
        projectId,
        queryParam('status', stringSchema('Task status filter.'), 'Task status filter.'),
        queryParam('minPriority', integerSchema(), 'Minimum task priority.'),
        queryParam(
          'sort',
          stringSchema(),
          'Task sort order; cursor paging requires createdAtDesc.'
        ),
        queryParam('limit', integerSchema(), 'Maximum number of tasks to return.'),
        queryParam('cursor', stringSchema(), 'Pagination cursor.'),
      ]
    ),
    '/api/projects/{projectId}/tasks/{taskId}': getOp(
      'getProjectTask',
      'Get project task details.',
      ['Tasks'],
      { '200': ok(ref('TaskDetailResponse')), '404': ok(ref('ApiError'), 'Not found') },
      [projectId, taskId]
    ),
    '/api/projects/{projectId}/library': getOp(
      'listProjectLibraryFiles',
      'List files in the project library.',
      ['Library'],
      { '200': ok(ref('ListFilesResponse')) },
      [
        projectId,
        queryParam('tags', stringSchema(), 'Comma-separated tag filter.'),
        ...['directory', 'recursive', 'search', 'mimeType', 'status', 'sortBy', 'sortOrder'].map(
          (name) => queryParam(name, stringSchema(), 'Library filter or ordering control.')
        ),
        queryParam('uploadSource', stringSchema(), 'Upload source filter.'),
        queryParam('limit', integerSchema(), 'Maximum number of files to return.'),
        queryParam('cursor', stringSchema(), 'Pagination cursor.'),
      ]
    ),
    '/api/projects/{projectId}/knowledge': getOp(
      'listProjectKnowledge',
      'List project knowledge graph entities.',
      ['Knowledge'],
      { '200': ok(ref('ListKnowledgeEntitiesResponse')) },
      [
        projectId,
        queryParam('limit', integerSchema(), 'Maximum number of entities to return.'),
        queryParam('offset', integerSchema(), 'Entity offset.'),
        queryParam('entityType', stringSchema(), 'Entity type filter.'),
      ]
    ),
    '/api/notifications': getOp(
      'listNotifications',
      'List user notifications.',
      ['Notifications'],
      { '200': ok(ref('ListNotificationsResponse')) },
      [
        queryParam('limit', integerSchema(), 'Maximum number of notifications to return.'),
        queryParam('cursor', stringSchema(), 'Pagination cursor.'),
        ...['projectId', 'sessionId', 'filter', 'type'].map((name) =>
          queryParam(name, stringSchema(), 'Notification scope or filter.')
        ),
      ]
    ),
    '/api/projects/{projectId}/triggers': getOp(
      'listProjectTriggers',
      'List project triggers.',
      ['Triggers'],
      { '200': ok(ref('ListTriggersResponse')) },
      [projectId]
    ),
    '/api/projects/{projectId}/agent-profiles': getOp(
      'listProjectAgentProfiles',
      'List project and builtin agent profiles.',
      ['Agent profiles'],
      { '200': ok(ref('ListAgentProfilesResponse')) },
      [projectId]
    ),
    '/api/projects/{projectId}/activity': getOp(
      'listProjectActivity',
      'List project activity events.',
      ['Activity'],
      { '200': ok(ref('ListActivityEventsResponse')) },
      [
        projectId,
        queryParam('limit', integerSchema(), 'Maximum number of events to return.'),
        ...['before', 'eventType', 'sessionId'].map((name) =>
          queryParam(name, stringSchema(), 'Activity cursor or filter.')
        ),
      ]
    ),
    '/api/nodes': getOp(
      'listNodes',
      'List infrastructure nodes for the authenticated user.',
      ['Nodes'],
      { '200': ok(arrayOf(ref('Node'))) }
    ),
    '/api/workspaces/{id}': getOp(
      'getWorkspace',
      'Get workspace details.',
      ['Workspaces'],
      { '200': ok(ref('WorkspaceResponse')), '404': ok(ref('ApiError'), 'Not found') },
      [workspaceId]
    ),
    '/api/workspaces/{id}/ports': getOp(
      'listWorkspacePorts',
      'List detected ports for a workspace.',
      ['Workspaces'],
      { '200': ok(ref('PortsResponse')) },
      [workspaceId]
    ),
    '/api/workspaces/{id}/port-access': getOp(
      'createWorkspacePortAccess',
      'Create an access token and URL for a workspace port.',
      ['Workspaces'],
      { '200': ok(ref('PortAccessResponse')) },
      [workspaceId, queryParam('port', integerSchema(), 'Workspace port number.')]
    ),
    ...cliWorkflowPaths,
  },
  components: {
    securitySchemes: {
      sessionCookie: {
        type: 'apiKey',
        in: 'header',
        name: 'Cookie',
      },
    },
    schemas: {
      ApiError: objectSchema(
        {
          error: stringSchema(),
          message: stringSchema(),
        },
        ['error', 'message']
      ),
      AuthUser: objectSchema({
        id: stringSchema(),
        email: stringSchema(),
        name: stringSchema(),
      }),
      TokenLoginRequest: objectSchema({ token: stringSchema() }, ['token']),
      DeviceTokenRequest: objectSchema({ deviceCode: stringSchema() }, ['deviceCode']),
      TokenLoginResponse: objectSchema(
        {
          success: booleanSchema(),
          user: ref('AuthUser'),
          sessionCookie: stringSchema(),
        },
        ['success', 'sessionCookie']
      ),
      DeviceCodeResponse: objectSchema(
        {
          deviceCode: stringSchema(),
          userCode: stringSchema(),
          verificationUri: stringSchema(),
          verificationUriComplete: stringSchema(),
          expiresIn: integerSchema(),
          interval: integerSchema(),
        },
        [
          'deviceCode',
          'userCode',
          'verificationUri',
          'verificationUriComplete',
          'expiresIn',
          'interval',
        ]
      ),
      Project: objectSchema({ ...projectBaseFields }, ['id', 'name']),
      // Mirrors packages/shared/src/types/project.ts's ProjectSummary — the
      // actual shape GET /api/projects returns (toProjectSummaryResponse() in
      // apps/api/src/routes/projects/crud.ts), NOT the full Project shape.
      // See the regression test at
      // apps/api/tests/unit/routes/projects-list-response-shape.test.ts.
      ProjectSummary: objectSchema(
        {
          id: stringSchema(),
          name: stringSchema(),
          repository: stringSchema(),
          githubRepoId: nullable(integerSchema()),
          defaultBranch: stringSchema(),
          repoProvider: stringSchema(),
          status: stringSchema(),
          activeWorkspaceCount: integerSchema(),
          activeSessionCount: integerSchema(),
          lastActivityAt: nullable(dateTimeSchema()),
          createdAt: dateTimeSchema(),
          taskCountsByStatus: objectSchema({}, [], true),
        },
        ['id', 'name', 'repository', 'defaultBranch', 'repoProvider', 'status', 'createdAt']
      ),
      ListProjectsResponse: objectSchema(
        {
          projects: arrayOf(ref('ProjectSummary')),
          nextCursor: nullable(stringSchema()),
        },
        ['projects']
      ),
      ProjectDetailResponse: objectSchema(
        {
          ...projectBaseFields,
          recentSessions: arrayOf(ref('ChatSession')),
        },
        ['id', 'name']
      ),
      ChatSession: objectSchema(
        {
          id: stringSchema(),
          projectId: stringSchema(),
          workspaceId: nullable(stringSchema()),
          topic: nullable(stringSchema()),
          status: stringSchema(),
          startedAt: nullable(dateTimeSchema()),
          lastMessageAt: nullable(dateTimeSchema()),
          messageCount: integerSchema(),
          taskId: nullable(stringSchema()),
          agentSessionId: nullable(stringSchema()),
          agentType: nullable(stringSchema()),
          task: nullable(ref('ChatSessionTask')),
        },
        ['id']
      ),
      ChatSessionTask: objectSchema(
        {
          id: stringSchema(),
          status: stringSchema(),
          executionStep: nullable(stringSchema()),
          errorMessage: nullable(stringSchema()),
          outputBranch: nullable(stringSchema()),
          outputPrUrl: nullable(stringSchema()),
          outputSummary: nullable(stringSchema()),
          finalizedAt: nullable(dateTimeSchema()),
          taskMode: nullable(stringSchema()),
          agentProfileHint: nullable(stringSchema()),
        },
        ['id', 'status']
      ),
      ChatMessage: objectSchema(
        {
          id: stringSchema(),
          sessionId: stringSchema(),
          role: stringSchema(),
          content: stringSchema(),
          createdAt: numberSchema(),
          metadata: objectSchema({}, [], true),
        },
        ['id', 'role', 'content']
      ),
      ListSessionsResponse: objectSchema(
        {
          sessions: arrayOf(ref('ChatSession')),
          total: integerSchema(),
        },
        ['sessions']
      ),
      SessionDetailResponse: objectSchema(
        {
          session: ref('ChatSession'),
          messages: arrayOf(ref('ChatMessage')),
          hasMore: booleanSchema(),
          state: nullable(objectSchema({}, [], true)),
        },
        ['session', 'messages', 'hasMore']
      ),
      ResourceRequirements: objectSchema(
        {
          minVcpu: {
            ...numberSchema('Minimum positive vCPU count requested by the workload.'),
            exclusiveMinimum: 0,
          },
          minMemoryGb: {
            ...numberSchema('Minimum positive memory in GiB requested by the workload.'),
            exclusiveMinimum: 0,
          },
          minDiskGb: {
            ...numberSchema(
              'Minimum boot disk size in GiB requested by the workload. Zero is allowed.'
            ),
            minimum: 0,
          },
          exclusiveNode: booleanSchema('Whether the workload requests exclusive use of its node.'),
          requiredOs: {
            type: 'string',
            enum: [...REQUIRED_OS_VALUES],
            description:
              'Required operating system. Omit to inherit or choose "any" to clear an inherited requirement.',
          },
        },
        [],
        true
      ),
      SubmitTaskRequest: objectSchema(
        {
          prompt: stringSchema(),
          agentType: stringSchema(),
          agentProfile: stringSchema(),
          contextSummary: stringSchema(),
          parentTaskId: stringSchema(),
          nodeId: stringSchema(),
          workspaceId: stringSchema(),
          provider: stringSchema(),
          vmLocation: stringSchema(),
          vmSize: {
            ...stringSchema(
              'Deprecated legacy size hint. Prefer resourceRequirements; SAM compatibility policy translates old tiers.'
            ),
            deprecated: true,
          },
          resourceRequirements: ref('ResourceRequirements'),
          taskMode: stringSchema(),
          devcontainerConfigName: stringSchema(),
        },
        ['prompt']
      ),
      SubmitTaskResponse: objectSchema(
        {
          taskId: stringSchema(),
          sessionId: stringSchema(),
          branchName: stringSchema(),
          status: stringSchema(),
        },
        ['taskId', 'status']
      ),
      Task: objectSchema({ ...taskBaseFields }, ['id', 'title', 'status']),
      ListTasksResponse: objectSchema(
        {
          tasks: arrayOf(ref('Task')),
          nextCursor: nullable(stringSchema()),
        },
        ['tasks']
      ),
      TaskDetailResponse: objectSchema(
        {
          ...taskBaseFields,
          dependencies: arrayOf(objectSchema({}, [], true)),
          blocked: booleanSchema(),
        },
        ['id', 'title', 'status']
      ),
      ProjectFileTag: objectSchema(
        {
          fileId: stringSchema(),
          tag: stringSchema(),
          tagSource: stringSchema(),
        },
        ['fileId', 'tag', 'tagSource']
      ),
      ProjectFile: objectSchema(
        {
          id: stringSchema(),
          projectId: stringSchema(),
          filename: stringSchema(),
          directory: stringSchema(),
          mimeType: stringSchema(),
          sizeBytes: integerSchema(),
          description: nullable(stringSchema()),
          uploadedBy: stringSchema(),
          uploadSource: stringSchema(),
          uploadSessionId: nullable(stringSchema()),
          uploadTaskId: nullable(stringSchema()),
          replacedAt: nullable(dateTimeSchema()),
          replacedBy: nullable(stringSchema()),
          status: stringSchema(),
          extractedTextPreview: nullable(stringSchema()),
          createdAt: dateTimeSchema(),
          updatedAt: dateTimeSchema(),
          tags: arrayOf(ref('ProjectFileTag')),
        },
        ['id', 'projectId', 'filename', 'sizeBytes', 'uploadSource', 'createdAt']
      ),
      ListFilesResponse: objectSchema(
        {
          files: arrayOf(ref('ProjectFile')),
          cursor: nullable(stringSchema()),
          total: integerSchema(),
        },
        ['files', 'total']
      ),
      KnowledgeEntity: objectSchema(
        {
          id: stringSchema(),
          name: stringSchema(),
          entityType: stringSchema(),
          description: nullable(stringSchema()),
          observationCount: integerSchema(),
          createdAt: integerSchema(),
          updatedAt: integerSchema(),
        },
        ['id', 'name', 'entityType', 'updatedAt']
      ),
      ListKnowledgeEntitiesResponse: objectSchema(
        {
          entities: arrayOf(ref('KnowledgeEntity')),
          total: integerSchema(),
        },
        ['entities', 'total']
      ),
      Notification: objectSchema(
        {
          id: stringSchema(),
          type: stringSchema(),
          title: stringSchema(),
          message: stringSchema(),
          read: booleanSchema(),
          createdAt: dateTimeSchema(),
        },
        ['id', 'type', 'title', 'read']
      ),
      ListNotificationsResponse: objectSchema(
        {
          notifications: arrayOf(ref('Notification')),
          unreadCount: integerSchema(),
          nextCursor: nullable(stringSchema()),
        },
        ['notifications']
      ),
      Trigger: objectSchema(
        {
          id: stringSchema(),
          projectId: stringSchema(),
          userId: stringSchema(),
          name: stringSchema(),
          description: nullable(stringSchema()),
          status: stringSchema(),
          sourceType: {
            type: 'string',
            enum: ['cron', 'webhook', 'github'],
            description: 'Trigger source. Cron fields are null for event-driven sources.',
          },
          cronExpression: nullable(stringSchema()),
          cronTimezone: stringSchema(),
          skipIfRunning: booleanSchema(),
          promptTemplate: stringSchema(),
          agentProfileId: nullable(stringSchema()),
          taskMode: stringSchema(),
          vmSizeOverride: nullable(
            stringSchema(
              'Deprecated legacy size hint. Prefer resourceRequirementsJson/resourceRequirements on write paths.'
            )
          ),
          resourceRequirementsJson: nullable(
            stringSchema('Persisted modern workload requirements JSON for trigger compatibility.')
          ),
          maxConcurrent: integerSchema(),
          lastTriggeredAt: nullable(dateTimeSchema()),
          triggerCount: integerSchema(),
          nextFireAt: nullable(dateTimeSchema()),
          createdAt: dateTimeSchema(),
          updatedAt: dateTimeSchema(),
          cronHumanReadable: stringSchema(),
          webhookConfig: ref('WebhookTriggerConfig'),
        },
        ['id', 'name', 'sourceType', 'cronExpression', 'nextFireAt']
      ),
      WebhookTriggerFilter: objectSchema(
        {
          path: stringSchema('Dot-separated path in the JSON request body.'),
          operator: { type: 'string', enum: [...WEBHOOK_FILTER_OPERATORS] },
          value: { type: ['string', 'number', 'boolean', 'null'] },
        },
        ['path', 'operator']
      ),
      WebhookTriggerConfig: objectSchema(
        {
          sourceLabel: nullable(stringSchema()),
          filterMode: { type: 'string', enum: ['all', 'any'] },
          filters: arrayOf(ref('WebhookTriggerFilter')),
          includedHeaders: arrayOf(stringSchema()),
          verification: objectSchema(
            {
              scheme: { type: 'string', enum: [...WEBHOOK_VERIFICATION_SCHEMES] },
              header: stringSchema('hmac_sha256_body only: the header carrying the HMAC.'),
            },
            ['scheme']
          ),
          eventId: nullable(
            objectSchema(
              {
                path: stringSchema('Dot path of the sender event ID in the JSON body.'),
                header: stringSchema('Header carrying the sender event ID.'),
              },
              []
            )
          ),
          endpointUrl: stringSchema(
            'Address the sender calls. Signed automations each have their own; not a credential.'
          ),
          tokenLastFour: nullable(
            stringSchema(
              'Only the final four token characters; never credential material. Null for signed automations.'
            )
          ),
          tokenCreatedAt: nullable(dateTimeSchema()),
          tokenRotatedAt: nullable(dateTimeSchema()),
          signingSecret: nullable(
            objectSchema(
              {
                set: booleanSchema(),
                setAt: nullable(dateTimeSchema()),
                setBy: nullable(stringSchema()),
              },
              ['set', 'setAt', 'setBy']
            )
          ),
          setup: objectSchema(
            {
              state: { type: 'string', enum: [...WEBHOOK_SETUP_STATES] },
              secretEntryUrl: stringSchema(
                'Page where a person with write access saves the signing secret. Not a credential.'
              ),
              lastEventAt: nullable(dateTimeSchema()),
              waiting: { type: 'integer', minimum: 0 },
              lastRejection: nullable(
                objectSchema(
                  { reason: stringSchema(), at: dateTimeSchema(), hint: stringSchema() },
                  ['reason', 'at', 'hint']
                )
              ),
            },
            ['state', 'secretEntryUrl', 'lastEventAt', 'waiting', 'lastRejection']
          ),
        },
        [
          'sourceLabel',
          'filterMode',
          'filters',
          'includedHeaders',
          'verification',
          'eventId',
          'endpointUrl',
          'tokenLastFour',
          'tokenCreatedAt',
          'tokenRotatedAt',
          'signingSecret',
        ]
      ),
      ListTriggersResponse: objectSchema(
        {
          triggers: arrayOf(ref('Trigger')),
        },
        ['triggers']
      ),
      AgentProfile: objectSchema(
        {
          id: stringSchema(),
          projectId: nullable(stringSchema()),
          userId: stringSchema(),
          name: stringSchema(),
          description: nullable(stringSchema()),
          agentType: stringSchema(),
          model: nullable(stringSchema()),
          permissionMode: nullable(stringSchema()),
          systemPromptAppend: nullable(stringSchema()),
          maxTurns: nullable(integerSchema()),
          timeoutMinutes: nullable(integerSchema()),
          vmSizeOverride: nullable(
            stringSchema(
              'Deprecated legacy size hint. Prefer modern workload requirements on profiles/skills.'
            )
          ),
          resourceRequirementsJson: nullable(
            stringSchema('Persisted modern workload requirements JSON for profile compatibility.')
          ),
          workspaceProfile: nullable(stringSchema()),
          devcontainerConfigName: nullable(stringSchema()),
          taskMode: nullable(stringSchema()),
          isBuiltin: booleanSchema(),
          createdAt: dateTimeSchema(),
          updatedAt: dateTimeSchema(),
        },
        ['id', 'name', 'agentType']
      ),
      ListAgentProfilesResponse: objectSchema(
        {
          items: arrayOf(ref('AgentProfile')),
        },
        ['items']
      ),
      ActivityEvent: objectSchema(
        {
          id: stringSchema(),
          eventType: stringSchema(),
          actorType: stringSchema(),
          actorId: nullable(stringSchema()),
          workspaceId: nullable(stringSchema()),
          sessionId: nullable(stringSchema()),
          taskId: nullable(stringSchema()),
          payload: nullable(objectSchema({}, [], true)),
          createdAt: integerSchema(),
        },
        ['id', 'eventType', 'payload', 'createdAt']
      ),
      ListActivityEventsResponse: objectSchema(
        {
          events: arrayOf(ref('ActivityEvent')),
          hasMore: booleanSchema(),
        },
        ['events']
      ),
      Node: objectSchema(
        {
          id: stringSchema(),
          provider: stringSchema(),
          name: stringSchema(),
          status: stringSchema(),
          healthStatus: stringSchema(),
          location: stringSchema(),
          vmSize: stringSchema(
            'Legacy compatibility size label; may not identify provider-native hardware.'
          ),
          providerInstanceType: nullable(
            stringSchema('Provider-native instance type/SKU when known.')
          ),
          providerInstanceVcpuCount: nullable(
            numberSchema('Provider-native vCPU count when known.')
          ),
          providerInstanceMemoryMb: nullable(
            numberSchema('Provider-native memory in MiB when known.')
          ),
          providerInstanceDiskGb: nullable(
            numberSchema('Provider-native disk size in GiB when known.')
          ),
          ipAddress: stringSchema(),
          domain: stringSchema(),
          workspaceCount: integerSchema(),
          lastHeartbeatAt: nullable(dateTimeSchema()),
          createdAt: dateTimeSchema(),
        },
        ['id', 'status']
      ),
      WorkspaceResponse: objectSchema(
        {
          id: stringSchema(),
          userId: stringSchema(),
          nodeId: nullable(stringSchema()),
          projectId: nullable(stringSchema()),
          displayName: nullable(stringSchema()),
          status: stringSchema(),
          url: stringSchema(),
          repository: stringSchema(),
          branch: stringSchema(),
          createdAt: dateTimeSchema(),
          updatedAt: dateTimeSchema(),
        },
        ['id', 'status']
      ),
      DetectedPort: objectSchema(
        {
          port: integerSchema(),
          address: stringSchema(),
          label: stringSchema(),
          url: stringSchema(),
          detectedAt: dateTimeSchema(),
        },
        ['port']
      ),
      PortsResponse: objectSchema(
        {
          ports: arrayOf(ref('DetectedPort')),
        },
        ['ports']
      ),
      PortAccessResponse: objectSchema(
        {
          token: stringSchema(),
          url: stringSchema(),
          port: integerSchema(),
        },
        ['token', 'url', 'port']
      ),
    },
  },
};

// Merge new methods without replacing the existing typed inspection schemas.
for (const [path, methods] of Object.entries(cliWorkflowMutations)) {
  samCliOpenApiDocument.paths[path] = { ...samCliOpenApiDocument.paths[path], ...methods };
}
