/**
 * Architectural enumeration test for `.claude/rules/61-guards-must-cover-every-runtime.md`.
 *
 * Workspace/node deletion leaks are writer-inventory bugs: adding one terminal
 * teardown path without the shared lifecycle finalizer can leave D1 lifecycle
 * mirrors (agent_sessions, compute_usage, ProjectData session summaries) active
 * after the workspace or node has gone terminal.
 *
 * Every file that writes workspace/node deletion state or calls a terminal
 * teardown primitive must either route through the shared finalizer path or be
 * explicitly allowlisted with a reason. A synthetic unguarded writer assertion
 * keeps the detector honest when patterns change.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { collectSourceFiles, SRC_ROOT } from '../../helpers/source-tree';

interface TerminalWriterEvidence {
  kind: string;
  matchedText: string;
  excerpt: string;
}

const TERMINAL_WRITER_PATTERNS: Array<{ kind: string; pattern: RegExp }> = [
  { kind: 'workspace_or_node_deleted_object_write', pattern: /status\s*:\s*['"]deleted['"]/g },
  // SQLite SET targets are unqualified; n.status is a predicate read, not a state write.
  {
    kind: 'workspace_or_node_deleted_sql_write',
    pattern: /(?<!\.)\bstatus\s*=\s*['"]deleted['"]/g,
  },
  { kind: 'workspace_or_node_drizzle_delete', pattern: /delete\(schema\.(workspaces|nodes)\)/g },
  { kind: 'workspace_or_node_sql_delete', pattern: /DELETE\s+FROM\s+(workspaces|nodes)/gi },
  { kind: 'cf_container_teardown', pattern: /destroyVmAgentContainer\s*\(/g },
  { kind: 'node_stop_helper', pattern: /stopNodeResources\s*\(/g },
  { kind: 'node_delete_helper', pattern: /deleteNodeResources\s*\(/g },
  { kind: 'strict_node_delete_helper', pattern: /deleteNodeResourcesStrict\s*\(/g },
  {
    kind: 'deployment_node_retire_helper',
    pattern: /retireDeletedDeploymentNodeRecord\s*\(/g,
  },
  { kind: 'workspace_delete_helper', pattern: /cleanupWorkspaceForDeletion\s*\(/g },
  { kind: 'task_cleanup_helper', pattern: /cleanupTaskRun\s*\(/g },
  { kind: 'instant_runtime_ended_helper', pattern: /persistRuntimeEnded\s*\(/g },
];

const DIRECT_FINALIZER_SYMBOL = 'finalizeWorkspaceLifecycleClosure';

const SHARED_FINALIZER_ROUTE_SYMBOLS = [
  DIRECT_FINALIZER_SYMBOL,
  'stopNodeResources(',
  'deleteNodeResources(',
  'retireDeletedDeploymentNodeRecord(',
  'cleanupWorkspaceForDeletion(',
  'persistRuntimeEnded(',
];

/**
 * Files that legitimately match terminal-teardown patterns without owning D1
 * lifecycle closure. Keep reasons concrete: each exception is an architectural
 * decision that future deletion writers must not copy blindly.
 */
const ALLOWLIST: Record<string, string> = {
  'durable-objects/task-runner/boot-recovery.ts':
    'Replaces only a fresh managed VM before any workspace exists: atomic quarantine excludes every workspace, other task owner and live placement claim. Strict teardown proves runtime termination before marking only that node deleted; no workspace/session lifecycle exists to finalize.',
  'durable-objects/task-runner/task-execution-authority.ts':
    'Cancelled allocation compensation claims only this runner’s newly allocated empty managed host, excluding active reservations, other task ownership and live placement claims. Strict teardown closes no active workspace; the destroying-node handoff sweep owns final D1 node closure. This exception permits only the strict external-delete primitive, not terminal row writes.',
  'durable-objects/task-runner/node-provisioning-rejected-node.ts':
    'Deletes a freshly-created D1 node row only after the provider rejected its create (capacity or account quota) and only while provider_instance_id IS NULL, before any workspace or agent_session exists.',
  'durable-objects/node-lifecycle-tunnel-failure.ts':
    'Deletes only the exact managed VM placeholder after positive proof that no attempt requested provider creation. Its atomic predicate excludes provider identity, active/stopping workspace reservations, deployment references and live placement claims. Direct workspace failure reporting already ends metering; no VM or agent_session ever existed to finalize. Only node-row deletion is permitted.',
  'scheduled/session-snapshot-purge.ts':
    'Destroys expired cf-container snapshot runtime state after the ProjectData session is stopped; it does not mark workspace/node rows deleted, and the container DO routes D1 runtime termination through persistRuntimeEnded().',
  'services/deployment-provisioning.ts':
    'Abandons a fresh deployment node record after environment-link race loss before any workspace can reference the node.',
  'services/node-provisioning-publish.ts':
    'Extracted from node-provisioning.ts: strict teardown destroys the VM provisioning just created when its allocation lost authority during the create, before it is published. No workspace can be admitted to an unpublished node, so no lifecycle a finalizer owns can be open; normal node/workspace deletion remains owned by node-resource-lifecycle.ts and node-resource-deletion.ts.',
  'services/node-provisioning-failure.ts':
    'Extracted failure finalization removes only a creating node after pre-identity provider rejection, fenced on exact incarnation and rejection proof, before any workspace can be admitted. No workspace/session exists to finalize; only node-row deletion is permitted.',
  'services/node-provisioning-race-cleanup.ts':
    'Extracted from node-provisioning.ts: strict teardown of a provider VM that provisioning created but lost the lifecycle/authority race to publish. No workspace exists on that VM yet, so no lifecycle a finalizer owns can be open; it permits only the strict external-delete primitive.',
  'services/provisioning-authority.ts':
    'Post-allocation compensation for a node this request just created. It refuses any node that already has an attached workspace or deployment environment, so no lifecycle a finalizer owns can exist yet: the DELETE only removes a placeholder row that never reached the provider, and the strict-deletion call is the same external teardown primitive strict-node-deletion.ts is allowlisted for.',
  'services/strict-node-deletion.ts':
    'Strict external teardown deliberately does not mutate workspace/node rows; callers update D1 rows and invoke the shared finalizer only after external deletion succeeds.',
  'services/strict-node-termination-proof.ts':
    'Proof writers moved out of strict-node-deletion.ts. They mark workspaces deleted only in the same fenced step that records the node runtime termination proof (strict or attested), so the rows match the proof; the callers then run the shared removal tail (completeOwnerNodeRemoval) or the cleanup sweep, which own finalization.',
  'services/vm-agent-container.ts':
    'Transport wrapper around the VM_AGENT_CONTAINER Durable Object. Runtime-ended D1 writes happen inside the DO via persistRuntimeEnded().',
};

// Extraction must not turn provisioning compensation into a blanket exemption
// for future terminal workspace writes in either module.
const PROVISIONING_COMPENSATION_KINDS: Record<string, ReadonlySet<string>> = {
  'durable-objects/task-runner/boot-recovery.ts': new Set([
    'strict_node_delete_helper',
    'workspace_or_node_deleted_sql_write',
  ]),
  'durable-objects/task-runner/task-execution-authority.ts': new Set(['strict_node_delete_helper']),
  'durable-objects/task-runner/node-provisioning-rejected-node.ts': new Set([
    'workspace_or_node_sql_delete',
  ]),
  'services/node-provisioning-publish.ts': new Set(['strict_node_delete_helper']),
  'durable-objects/node-lifecycle-tunnel-failure.ts': new Set(['workspace_or_node_sql_delete']),
  'services/node-provisioning-failure.ts': new Set(['workspace_or_node_drizzle_delete']),
  'services/node-provisioning-race-cleanup.ts': new Set(['strict_node_delete_helper']),
};

function isAllowlistedWriter(relative: string, evidence: TerminalWriterEvidence[]): boolean {
  if (!(relative in ALLOWLIST)) return false;
  const allowedKinds = PROVISIONING_COMPENSATION_KINDS[relative];
  return (
    !allowedKinds ||
    evidence.every((item) => {
      if (!allowedKinds.has(item.kind)) return false;
      if (item.kind === 'workspace_or_node_deleted_sql_write') {
        return (
          relative === 'durable-objects/task-runner/boot-recovery.ts' &&
          /UPDATE nodes SET status = 'deleted'/.test(item.excerpt) &&
          /runtime_termination_confirmed_at IS NOT NULL/.test(item.excerpt)
        );
      }
      if (item.kind === 'workspace_or_node_sql_delete') {
        return /^DELETE\s+FROM\s+nodes$/i.test(item.matchedText);
      }
      if (item.kind === 'workspace_or_node_drizzle_delete') {
        return item.matchedText === 'delete(schema.nodes)';
      }
      return true;
    })
  );
}

function relativeToSrc(file: string): string {
  return path.relative(SRC_ROOT, file).split(path.sep).join('/');
}

function excerptAround(source: string, index: number): string {
  return source.slice(Math.max(0, index - 60), Math.min(source.length, index + 180));
}

function findTerminalWriterEvidence(source: string): TerminalWriterEvidence[] {
  const evidence: TerminalWriterEvidence[] = [];
  for (const { kind, pattern } of TERMINAL_WRITER_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      evidence.push({
        kind,
        matchedText: match[0],
        excerpt: excerptAround(source, match.index ?? 0)
          .replaceAll(/\s+/g, ' ')
          .trim(),
      });
    }
  }
  return evidence;
}

function routesThroughSharedFinalizer(source: string): boolean {
  if (SHARED_FINALIZER_ROUTE_SYMBOLS.some((symbol) => source.includes(symbol))) return true;

  // Task/session terminal cleanup delegates to the central service helper,
  // including dynamic imports from Durable Object modules.
  return (
    source.includes('cleanupTaskRun(') &&
    (source.includes("from './task-runner'") ||
      source.includes("from '../services/task-runner'") ||
      source.includes("from '../../services/task-runner'") ||
      source.includes("import('./task-runner')") ||
      source.includes("import('../services/task-runner')") ||
      source.includes("import('../../services/task-runner')"))
  );
}

describe('workspace/node terminal writers route through shared lifecycle finalizer', () => {
  const terminalWriterFiles = collectSourceFiles()
    .map((file) => {
      const source = readFileSync(file, 'utf8');
      return {
        relative: relativeToSrc(file),
        source,
        evidence: findTerminalWriterEvidence(source),
      };
    })
    .filter((file) => file.evidence.length > 0)
    .sort((a, b) => a.relative.localeCompare(b.relative));

  it('finds the known terminal writer inventory (guards against a silent no-op scan)', () => {
    expect(terminalWriterFiles.map((file) => file.relative)).toEqual(
      expect.arrayContaining([
        'durable-objects/vm-agent-container-runtime.ts',
        'routes/nodes.ts',
        'services/instant-session-launch.ts',
        'services/node-provisioning-publish.ts',
        'services/node-resource-deletion.ts',
        'services/node-resource-lifecycle.ts',
        'services/task-runner.ts',
        'services/workspace-cleanup.ts',
        'services/workspace-deletion.ts',
      ])
    );
    expect(terminalWriterFiles.length).toBeGreaterThanOrEqual(20);
  });

  it('rejects a synthetic unguarded writer so new unfinalized paths go red', () => {
    const source = `
      await db.update(schema.workspaces).set({ status: 'deleted', updatedAt: now });
      await env.DATABASE.prepare("DELETE FROM nodes WHERE id = ?").bind(nodeId).run();
    `;

    expect(findTerminalWriterEvidence(source).length).toBeGreaterThanOrEqual(2);
    expect(routesThroughSharedFinalizer(source)).toBe(false);
  });

  it('distinguishes a qualified termination-proof read from an actual deleted-state assignment', () => {
    const proofRead = `UPDATE workspaces SET status='error'
      WHERE EXISTS (SELECT 1 FROM nodes n WHERE n.status='deleted')`;
    expect(findTerminalWriterEvidence(proofRead)).toEqual([]);
    const actualWriter = `${proofRead}; UPDATE nodes SET status='deleted' WHERE id=?`;
    expect(findTerminalWriterEvidence(actualWriter)).toMatchObject([
      { kind: 'workspace_or_node_deleted_sql_write', matchedText: "status='deleted'" },
    ]);
    expect(routesThroughSharedFinalizer(actualWriter)).toBe(false);
    expect(
      isAllowlistedWriter(
        'services/direct-workspace-creation.ts',
        findTerminalWriterEvidence(actualWriter)
      )
    ).toBe(false);
  });

  it('accepts a synthetic writer routed through the shared finalizer', () => {
    const source = `
      await db.update(schema.workspaces).set({ status: 'deleted', updatedAt: now });
      await finalizeWorkspaceLifecycleClosure(env, { workspaceIds: [workspaceId] });
    `;

    expect(findTerminalWriterEvidence(source).length).toBeGreaterThan(0);
    expect(routesThroughSharedFinalizer(source)).toBe(true);
  });

  it('does not exempt terminal workspace writes in provisioning compensation modules', () => {
    for (const source of [
      `await db.update(schema.workspaces).set({ status: 'deleted' });`,
      `await db.delete(schema.workspaces);`,
      `await env.DATABASE.prepare('DELETE FROM workspaces WHERE id = ?').bind(id).run();`,
    ]) {
      const evidence = findTerminalWriterEvidence(source);
      expect(evidence).toHaveLength(1);
      for (const relative of Object.keys(PROVISIONING_COMPENSATION_KINDS)) {
        expect(isAllowlistedWriter(relative, evidence)).toBe(false);
      }
    }
  });

  it('limits cancelled allocation compensation to strict external teardown and rejects terminal node writes', () => {
    const relative = 'durable-objects/task-runner/task-execution-authority.ts';
    const teardown = 'await deleteNodeResourcesStrict(nodeId, userId, env);';
    expect(isAllowlistedWriter(relative, findTerminalWriterEvidence(teardown))).toBe(true);
    for (const terminalWrite of [
      "await db.update(schema.nodes).set({ status: 'deleted' });",
      'await db.delete(schema.nodes);',
      "await env.DATABASE.prepare('DELETE FROM nodes WHERE id = ?').bind(id).run();",
      'await env.DATABASE.prepare("UPDATE nodes SET status=\'deleted\' WHERE id=?").bind(id).run();',
      'await deleteNodeResources(nodeId, userId, env);',
      'await cleanupWorkspaceForDeletion(env, workspaceId);',
    ]) {
      const evidence = findTerminalWriterEvidence(`${teardown} ${terminalWrite}`);
      expect(evidence.length).toBeGreaterThanOrEqual(2);
      expect(isAllowlistedWriter(relative, evidence)).toBe(false);
    }
  });

  it('limits fresh boot recovery to termination-proven node closure', () => {
    const relative = 'durable-objects/task-runner/boot-recovery.ts';
    const proven =
      "UPDATE nodes SET status = 'deleted', updated_at = ? WHERE id = ? AND status = 'destroying' AND runtime_termination_confirmed_at IS NOT NULL";
    expect(isAllowlistedWriter(relative, findTerminalWriterEvidence(proven))).toBe(true);
    expect(
      isAllowlistedWriter(
        relative,
        findTerminalWriterEvidence(proven.replace('nodes', 'workspaces'))
      )
    ).toBe(false);
    expect(
      isAllowlistedWriter(
        relative,
        findTerminalWriterEvidence(
          proven.replace(' AND runtime_termination_confirmed_at IS NOT NULL', '')
        )
      )
    ).toBe(false);
  });

  it('every terminal writer routes through the finalizer or is explicitly allowlisted', () => {
    const unguarded = terminalWriterFiles
      .filter((file) => !isAllowlistedWriter(file.relative, file.evidence))
      .filter((file) => !routesThroughSharedFinalizer(file.source))
      .map((file) => ({
        file: file.relative,
        evidence: file.evidence.map((item) => item.kind),
      }));

    expect(
      unguarded,
      'These files write workspace/node terminal state or call a terminal teardown primitive without the shared lifecycle finalizer. ' +
        'Route through finalizeWorkspaceLifecycleClosure(), stopNodeResources(), deleteNodeResources(), cleanupTaskRun(), or add a concrete ALLOWLIST reason.'
    ).toEqual([]);
  });

  it('the allowlist has no stale entries', () => {
    const terminalWriterSet = new Set(terminalWriterFiles.map((file) => file.relative));
    const stale = Object.keys(ALLOWLIST).filter((relative) => !terminalWriterSet.has(relative));

    expect(
      stale,
      'These allowlist entries no longer match the terminal-writer scan — delete them so exemptions keep documenting real decisions.'
    ).toEqual([]);
  });

  it('allowlist entries carry written reasons', () => {
    for (const [relative, reason] of Object.entries(ALLOWLIST)) {
      expect(relative).toMatch(/\.ts$/);
      expect(reason.trim().split(/\s+/).length).toBeGreaterThanOrEqual(8);
    }
  });
});
