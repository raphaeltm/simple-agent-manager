// The owner's "Agent access" section: the workload identity trust setting (agent-trust.ts),
// edited here and nowhere else, and the most recent agent calls (agent-audit.ts).
import { readAudit, readUnverified } from './agent-audit';
import { activeAgentTrust, storedAgentTrust, TRUST_MAX_LENGTH } from './agent-trust';
import { escape } from './html';
import type { ServiceContext } from './types';

/** Agent calls the page lists. */
const PAGE_ENTRIES = 20;

const when = (time: number) => new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const short = (value: string | undefined) => (value ? escape(value.slice(0, 12)) : '');

export async function agentAccessSection(service: ServiceContext, origin: string): Promise<string> {
  const stored = await storedAgentTrust(service);
  const active = await activeAgentTrust(service);
  const entries = await readAudit(service, PAGE_ENTRIES);
  const unverified = await readUnverified(service);
  const state = active
    ? '<p><strong>On.</strong> Agents from the sources below may push to the internal repo, deploy, read job status and sync. Their tokens must name the audience <code>' +
      escape(active.audience) +
      '</code>.</p>' +
      (active.audience !== origin
        ? '<p class="deployment-status--attention">This setting was saved for another address of this service. Save it again here to use this address.</p>'
        : '')
    : stored
      ? '<p class="deployment-status--attention"><strong>Off: the saved setting is not valid.</strong> Fix it below or clear it.</p>'
      : '<p><strong>Off.</strong> No agent can use this service.</p>';
  const calls = entries.length
    ? '<ul class="agent-calls">' +
      entries
        .map(
          (entry) =>
            '<li><strong>' +
            escape(entry.action) +
            '</strong> ' +
            escape(entry.result) +
            ' (' +
            escape(entry.status) +
            (entry.reason ? ', ' + escape(entry.reason) : '') +
            ')' +
            (entry.commit ? ' <code>' + short(entry.commit) + '</code>' : '') +
            (entry.jobId ? ' job <code>' + short(entry.jobId) + '</code>' : '') +
            '<br><span class="muted">' +
            escape(when(entry.at)) +
            ' · project ' +
            escape(entry.projectId) +
            ' · user ' +
            escape(entry.userId) +
            (entry.taskId ? ' · task ' + escape(entry.taskId) : '') +
            '</span></li>'
        )
        .join('') +
      '</ul>'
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
  return (
    '<section class="agent-access"><h2>Agent access</h2>' +
    state +
    // Always closed: the page's auto-refresh pauses while an open <details> holds a form
    // (client-script.ts), so an open one would freeze build progress.
    '<details><summary>Trust setting</summary><p>JSON naming the SAM installation that issues agent tokens and the projects (and optionally users) whose agents you trust. Trusted agents can deploy to this installation with its Cloudflare credentials. Leave empty to turn agent access off. Only you can change this, here.</p><form method="post" action="/agent-trust"><textarea name="trust" rows="8" maxlength="' +
    String(TRUST_MAX_LENGTH) +
    '" spellcheck="false" placeholder="{&quot;issuer&quot;: &quot;https://api.example.com/oidc&quot;, &quot;allowedSources&quot;: [{&quot;projectId&quot;: &quot;…&quot;}]}">' +
    escape(stored?.raw ?? '') +
    '</textarea><button class="quiet">Save trust setting</button></form></details>' +
    '<h3>Recent agent calls</h3>' +
    calls +
    refusedCount +
    '</section>'
  );
}
