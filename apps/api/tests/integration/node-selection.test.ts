/**
 * Integration tests for node selection subsystem (TDF-3).
 *
 * Source contract tests verifying cross-module wiring:
 * 1. Concurrent warm pool claiming: two tasks try to claim same node
 * 2. D1 state changes between query and claim
 * 3. Node selector -> NodeLifecycle DO -> D1 state coordination
 *
 * These tests validate the wiring between modules, not the individual
 * function behavior (which is covered by unit tests).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Extract a section of source code between two marker strings.
 * Throws if either marker is not found or if end precedes start.
 */
function extractSection(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + 1);
  if (start === -1) throw new Error(`Start marker not found: ${startMarker}`);
  if (end === -1) throw new Error(`End marker not found: ${endMarker}`);
  if (end <= start)
    throw new Error(`End marker "${endMarker}" precedes start marker "${startMarker}"`);
  return source.slice(start, end);
}

const doSource = readFileSync(
  resolve(process.cwd(), 'src/durable-objects/node-lifecycle-warm-pool.ts'),
  'utf8'
);
const serviceSource = readFileSync(
  resolve(process.cwd(), 'src/services/node-lifecycle.ts'),
  'utf8'
);
const submitRouteSource = readFileSync(
  resolve(process.cwd(), 'src/services/submit-vm-task.ts'),
  'utf8'
);
const mcpDispatchRouteSource = readFileSync(
  resolve(process.cwd(), 'src/routes/mcp/dispatch-tool.ts'),
  'utf8'
);
const samSessionDispatchSource = readFileSync(
  resolve(process.cwd(), 'src/durable-objects/sam-session/tools/dispatch-task.ts'),
  'utf8'
);
const triggerSubmitSource = readFileSync(
  resolve(process.cwd(), 'src/services/trigger-submit.ts'),
  'utf8'
);
const reservedTaskSubmissionSource = readFileSync(
  resolve(process.cwd(), 'src/services/reserved-task-submission.ts'),
  'utf8'
);
const reservedTaskSubmissionIntentSource = readFileSync(
  resolve(process.cwd(), 'src/services/reserved-task-submission-intent.ts'),
  'utf8'
);
const triggerSubmitPlacementPathSource = [
  triggerSubmitSource,
  reservedTaskSubmissionSource,
  reservedTaskSubmissionIntentSource,
].join('\n');
const retrySubtaskSource = readFileSync(
  resolve(process.cwd(), 'src/durable-objects/sam-session/tools/retry-subtask.ts'),
  'utf8'
);
const taskRunSource = readFileSync(resolve(process.cwd(), 'src/routes/tasks/run.ts'), 'utf8');
const mcpOrchestrationToolsSource = readFileSync(
  resolve(process.cwd(), 'src/routes/mcp/orchestration-tools.ts'),
  'utf8'
);
const taskRunnerSource = [
  'index.ts',
  'types.ts',
  'node-steps.ts',
  'node-selection.ts',
  'node-selection-shared.ts',
  'workspace-steps.ts',
  'workspace-placement-rejection.ts',
  'agent-session-step.ts',
  'state-machine.ts',
  'helpers.ts',
  // Last: the warm-claim tests below slice from `tryClaimWarmNode` to the end.
  'warm-node-claim.ts',
]
  .map((f) => readFileSync(resolve(process.cwd(), 'src/durable-objects/task-runner', f), 'utf8'))
  .join('\n');

// =============================================================================
// Concurrent warm pool claiming — safety mechanisms
// =============================================================================

describe('concurrent warm pool claiming safety', () => {
  describe('NodeLifecycle DO tryClaim is the single point of truth', () => {
    it('tryClaim only succeeds when status is warm', () => {
      const tryClaimSection = extractSection(doSource, 'async tryClaim(', 'async getStatus(');
      expect(tryClaimSection).toContain("state.status !== 'warm'");
      expect(tryClaimSection).toContain('claimed: false');
    });

    it('tryClaim transitions warm -> active atomically via DO storage', () => {
      const tryClaimSection = extractSection(doSource, 'async tryClaim(', 'async getStatus(');
      // State update via storage.put is atomic within a DO
      expect(tryClaimSection).toContain("state.status = 'active'");
      expect(tryClaimSection).toContain("this.ctx.storage.put('state', state)");
    });

    it('tryClaim sets claimedByTask for traceability', () => {
      const tryClaimSection = extractSection(doSource, 'async tryClaim(', 'async getStatus(');
      expect(tryClaimSection).toContain('state.claimedByTask = taskId');
    });

    it('second claim on same node returns claimed: false (already active)', () => {
      // Once tryClaim succeeds, status is 'active'. Next tryClaim sees
      // status !== 'warm' and returns false.
      const tryClaimSection = extractSection(doSource, 'async tryClaim(', 'async getStatus(');
      expect(tryClaimSection).toContain("state.status !== 'warm'");
      expect(tryClaimSection).toContain("let reason: WarmNodeClaimRefusalReason = 'node_active'");
      expect(tryClaimSection).toContain(
        'return { claimed: false, state: this.toPublicState(state), reason }'
      );
    });

    it('tryClaim returns false for null state (uninitialized DO)', () => {
      const tryClaimSection = doSource.slice(
        doSource.indexOf('async tryClaim('),
        doSource.indexOf('async getStatus(')
      );
      expect(tryClaimSection).toContain('if (!state)');
      expect(tryClaimSection).toContain('claimed: false');
    });
  });

  describe('TaskRunner DO warm claiming uses same pattern', () => {
    it('TaskRunner tryClaimWarmNode re-checks D1 freshness', () => {
      const section = taskRunnerSource.slice(
        taskRunnerSource.indexOf('async function tryClaimWarmNode(')
      );
      expect(section).toContain("status = 'running' AND warm_since IS NOT NULL");
      // Fresh check query
      expect(section).toContain("WHERE id = ? AND status = 'running' AND warm_since IS NOT NULL");
    });

    it('TaskRunner tryClaimWarmNode claims via NodeLifecycle DO stub', () => {
      expect(taskRunnerSource).toContain('NODE_LIFECYCLE.idFromName(nodeId)');
      expect(taskRunnerSource).toContain(
        'stub.tryClaim(state.taskId, recoverySourceTaskGuard(state))'
      );
    });

    it('TaskRunner tryClaimWarmNode catches claim failures and tries next', () => {
      const section = taskRunnerSource.slice(
        taskRunnerSource.indexOf('async function tryClaimWarmNode(')
      );
      expect(section).toContain('} catch (error) {');
    });

    it('TaskRunner tryClaimWarmNode returns null if no warm node claimed', () => {
      const section = taskRunnerSource.slice(
        taskRunnerSource.indexOf('async function tryClaimWarmNode(')
      );
      expect(section).toContain('return null');
    });
  });

  describe('NodeLifecycle service wrapper', () => {
    it('service.tryClaim uses idFromName for deterministic DO mapping', () => {
      expect(serviceSource).toContain('env.NODE_LIFECYCLE.idFromName(nodeId)');
    });

    it('service.tryClaim forwards taskId to DO stub', () => {
      expect(serviceSource).toContain('stub.tryClaim(taskId)');
    });
  });
});

// =============================================================================
// Placement resolution duplication — Wave 2A migration guard
// =============================================================================

describe('placement resolution entry points', () => {
  it('keeps task-start placement resolution centralized across entry points', () => {
    const entryPoints = [
      { name: 'chat submit route', source: submitRouteSource },
      { name: 'MCP dispatch route', source: mcpDispatchRouteSource },
      { name: 'SAM session dispatch tool', source: samSessionDispatchSource },
      { name: 'trigger submit bridge', source: triggerSubmitPlacementPathSource },
      { name: 'SAM session retry tool', source: retrySubtaskSource },
      { name: 'task run route', source: taskRunSource },
      { name: 'MCP orchestration retry tool', source: mcpOrchestrationToolsSource },
    ];

    for (const entryPoint of entryPoints) {
      expect(entryPoint.source, entryPoint.name).toContain('placement-resolver');
      expect(entryPoint.source, entryPoint.name).toContain('resolveTaskStartPlacement');
      expect(entryPoint.source, entryPoint.name).toContain('startTaskRunnerDO');
      expect(entryPoint.source, entryPoint.name).not.toContain('resolveResourceReservation(');
      if (entryPoint.name === 'trigger submit bridge') {
        expect(triggerSubmitSource).toContain('submitReservedTask');
      }
    }
  });

  it('keeps TaskRunner final placement reservation centralized in reserveWorkspacePlacement', () => {
    expect(taskRunnerSource).toContain('reserveWorkspacePlacement(');
    expect(taskRunnerSource).toContain('workspace_placement_lost');
    expect(taskRunnerSource).not.toContain('INSERT INTO workspaces');
  });
});

// =============================================================================
// End-to-end node selection flow: selection -> provisioning wiring
// =============================================================================

describe('node selection to provisioning flow wiring', () => {
  it('TaskRunner handleNodeSelection falls through to provisioning on null', () => {
    const section = taskRunnerSource.slice(
      taskRunnerSource.indexOf('export async function handleNodeSelection('),
      taskRunnerSource.indexOf('export async function handleNodeProvisioning(')
    );
    // When no node found, advance to provisioning
    expect(section).toContain("advanceToStep(state, 'node_provisioning')");
  });

  it('TaskRunner handleNodeSelection tries warm pool before capacity', () => {
    const section = taskRunnerSource.slice(
      taskRunnerSource.indexOf('export async function handleNodeSelection('),
      taskRunnerSource.indexOf('export async function handleNodeProvisioning(')
    );
    const warmIdx = section.indexOf('tryClaimWarmNode');
    const capacityIdx = section.indexOf('findNodeWithCapacity');
    expect(warmIdx).toBeGreaterThan(-1);
    expect(capacityIdx).toBeGreaterThan(warmIdx);
  });

  it('TaskRunner handleNodeSelection checks preferred node before warm pool', () => {
    const section = taskRunnerSource.slice(
      taskRunnerSource.indexOf('export async function handleNodeSelection('),
      taskRunnerSource.indexOf('export async function handleNodeProvisioning(')
    );
    const preferredIdx = section.indexOf('preferredNodeId');
    const warmIdx = section.indexOf('tryClaimWarmNode');
    expect(preferredIdx).toBeGreaterThan(-1);
    expect(warmIdx).toBeGreaterThan(preferredIdx);
  });

  it('preferred node check accepts only creating or running status', () => {
    const section = taskRunnerSource.slice(
      taskRunnerSource.indexOf('export async function handleNodeSelection('),
      taskRunnerSource.indexOf('// Try warm pool first')
    );
    expect(section).toContain("!['creating', 'running'].includes(node.status)");
    expect(section).toContain('permanent: true');
  });

  it('preferred node check validates ownership (user_id match)', () => {
    const section = taskRunnerSource.slice(
      taskRunnerSource.indexOf('export async function handleNodeSelection('),
      taskRunnerSource.indexOf('// Try warm pool first')
    );
    expect(section).toContain('user_id = ?');
    expect(section).toContain('state.userId');
  });
});
