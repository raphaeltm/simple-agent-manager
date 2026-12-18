// The dashboard's Agents section: the workload identity trust setting (agent-trust.ts), edited
// here and nowhere else, the deploy queue (agent-queue.ts) and the most recent agent calls
// (agent-audit.ts). Long lists show their newest entries and fold the rest away.
import { type AuditEntry, readAudit, readUnverified } from './agent-audit';
import { readQueue } from './agent-queue';
import { activeAgentTrust, storedAgentTrust, TRUST_MAX_LENGTH } from './agent-trust';
import { escape } from './html';
import { chip, type Section } from './section';
import type { ServiceContext } from './types';

/** Agent calls the section reads, of the up to 250 the audit log keeps. */
const PAGE_ENTRIES = 50;
/** Agent calls and queue entries shown before "Show N more". */
const SHOWN_CALLS = 8;
const SHOWN_WAITING = 5;

const when = (time: number) => new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const short = (value: string | undefined) => (value ? escape(value.slice(0, 12)) : '');

function auditItem(entry: AuditEntry): string {
  if (entry.actor === 'owner')
    return (
      '<li><p><strong>Owner approved an update across replaced GitHub history</strong> <code>' +
      short(entry.previousCommit) +
      '</code> → <code>' +
      short(entry.commit) +
      '</code> <span class="svc-when">' +
      escape(when(entry.at)) +
      '</span></p><p class="svc-meta">you</p></li>'
    );
  const reason = entry.reason ? ', ' + escape(entry.reason) : '';
  const commit = entry.commit ? ' <code>' + short(entry.commit) + '</code>' : '';
  const job = entry.jobId ? ' job <code>' + short(entry.jobId) + '</code>' : '';
  const task = entry.taskId ? ' · task ' + escape(entry.taskId) : '';
  const tone = entry.result === 'ok' ? '' : ' svc-call--refused';
  return (
    '<li class="svc-call' +
    tone +
    '"><p><strong>' +
    escape(entry.action) +
    '</strong> ' +
    escape(entry.result) +
    ' (' +
    escape(entry.status) +
    reason +
    ')' +
    commit +
    job +
    ' <span class="svc-when">' +
    escape(when(entry.at)) +
    '</span></p><p class="svc-meta">project ' +
    escape(entry.projectId) +
    ' · user ' +
    escape(entry.userId) +
    task +
    '</p></li>'
  );
}

/** The first `shown` items, then the rest folded behind "Show N more". */
function folded(items: string[], shown: number, more: (n: number) => string): string {
  if (items.length <= shown) return '<ul class="svc-list">' + items.join('') + '</ul>';
  return (
    '<ul class="svc-list">' +
    items.slice(0, shown).join('') +
    '</ul><details class="svc-more"><summary>' +
    more(items.length - shown) +
    '</summary><ul class="svc-list">' +
    items.slice(shown).join('') +
    '</ul></details>'
  );
}

export async function agentAccessSection(
  service: ServiceContext,
  origin: string
): Promise<Section> {
  const stored = await storedAgentTrust(service);
  const active = await activeAgentTrust(service);
  const entries = await readAudit(service, PAGE_ENTRIES);
  const unverified = await readUnverified(service);
  const queue = await readQueue(service);
  const named = (item: { taskId?: string; label?: string; projectId: string; userId: string }) =>
    escape(item.label ?? (item.taskId ? 'task ' + item.taskId : 'user ' + item.userId));
  const elsewhere = !!active && active.audience !== origin;
  const state = active
    ? '<p><strong>On.</strong> Agents from the sources below may push to the internal repo, deploy, read job status and sync. Their tokens must name the audience <code>' +
      escape(active.audience) +
      '</code>.</p>' +
      (elsewhere
        ? '<p class="svc-notice svc-notice--warn">This setting was saved for another address of this service. Save it again here to use this address.</p>'
        : '')
    : stored
      ? '<p class="svc-notice svc-notice--warn"><strong>Off: the saved setting is not valid.</strong> Fix it below or clear it.</p>'
      : '<p><strong>Off.</strong> No agent can use this service.</p>';
  const access =
    '<section class="svc-pane sam-glass sam-glass-rim agent-access"><div class="svc-pane-head"><h2>Agent access</h2>' +
    chip(active ? 'On' : stored ? 'Invalid' : 'Off', active ? 'ok' : stored ? 'warn' : 'neutral') +
    '</div>' +
    state +
    // Closed by default: the section does not refresh while an open disclosure holds a form
    // (client-script.ts), and an open one would hide the rest of the section.
    '<details><summary>Trust setting</summary><p>JSON naming the SAM installation that issues agent tokens and the projects (and optionally users) whose agents you trust. Trusted agents can deploy to this installation with its Cloudflare credentials. Leave empty to turn agent access off. Only you can change this, here.</p><form method="post" action="/agent-trust"><textarea class="sam-well" name="trust" rows="8" maxlength="' +
    String(TRUST_MAX_LENGTH) +
    '" spellcheck="false" placeholder="{&quot;issuer&quot;: &quot;https://api.example.com/oidc&quot;, &quot;allowedSources&quot;: [{&quot;projectId&quot;: &quot;…&quot;}]}">' +
    escape(stored?.raw ?? '') +
    '</textarea><button class="svc-btn sam-raised">Save trust setting</button></form></details></section>';
  const waiting = queue.queue.map(
    (entry) =>
      '<li><p>' +
      named(entry) +
      '</p><p class="svc-meta">reserved ' +
      escape(when(entry.reservedAt)) +
      '</p></li>'
  );
  const queueHtml =
    '<section class="svc-pane sam-glass sam-glass-rim"><div class="svc-pane-head"><h2>Deploy queue</h2>' +
    chip(
      queue.holder ? 'Held' + (waiting.length ? ' · ' + waiting.length + ' waiting' : '') : 'Free',
      queue.holder ? 'busy' : 'neutral'
    ) +
    '</div>' +
    (queue.holder
      ? '<p>Held by <strong>' +
        named(queue.holder) +
        '</strong> until ' +
        escape(when(queue.holder.expiresAt)) +
        '.</p>'
      : '<p class="muted">Free. No agent holds the deploy slot.</p>') +
    (waiting.length ? folded(waiting, SHOWN_WAITING, (n) => 'Show ' + n + ' more waiting') : '') +
    (queue.holder || waiting.length
      ? '<form method="post" action="/agent-queue-clear"><button class="svc-btn sam-raised">Clear the deploy queue</button></form>'
      : '') +
    '</section>';
  const calls = entries.length
    ? folded(entries.map(auditItem), SHOWN_CALLS, (n) => 'Show ' + n + ' older')
    : '<p class="muted">No agent calls yet.</p>';
  const refusedCount = unverified
    ? '<p class="muted">' +
      escape(unverified.count) +
      ' call(s) were refused before trust was established (an invalid token, or one from a source not listed); the last at ' +
      escape(when(unverified.lastAt)) +
      ' (' +
      escape(unverified.lastReason) +
      ').</p>'
    : '';
  const activity =
    '<section class="svc-pane sam-glass sam-glass-rim"><div class="svc-pane-head"><h2>Recent agent calls and owner approvals</h2></div>' +
    calls +
    refusedCount +
    '</section>';
  return {
    html: access + queueHtml + activity,
    refresh: queue.holder || waiting.length ? 30 : 120,
    attention: (!active && !!stored) || elsewhere,
  };
}
