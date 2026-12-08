/** A bounded staging fixture: GitHub itself signs and delivers the webhook.
 * No webhook key, hook configuration, arbitrary issue content, or VM is needed.
 * The operator must first check all projects sharing the repository for matching
 * enabled triggers, so the fixture cannot unexpectedly launch paid work.
 */
import assert from 'node:assert/strict';

function validateFixture(fixture, environment) {
  assert(environment === 'staging', 'GitHub-originated audit is staging-only');
  assert(fixture.mode === 'github-originated', 'Invalid GitHub-originated mode');
  assert(
    /^github-trigger-audit-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(fixture.marker),
    'Invalid marker'
  );
  assert(
    /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/.test(fixture.repository),
    'Invalid repository'
  );
  assert(
    Number.isSafeInteger(fixture.repositoryId) && fixture.repositoryId > 0,
    'Invalid repository ID'
  );
  assert(
    Number.isSafeInteger(fixture.installationId) && fixture.installationId > 0,
    'Invalid installation ID'
  );
  const inspect = fixture.operation === 'inspect';
  assert(fixture.operation === undefined || inspect, 'Invalid audit operation');
  if (inspect) {
    assert(
      Number.isSafeInteger(fixture.issueNumber) && fixture.issueNumber > 0,
      'Invalid issue number'
    );
    assert(
      typeof fixture.startedAt === 'string' &&
        new Date(fixture.startedAt).toISOString() === fixture.startedAt,
      'Invalid fixture start'
    );
  }
  if (fixture.expectedDeliveryIds !== undefined) {
    assert(
      inspect &&
        Array.isArray(fixture.expectedDeliveryIds) &&
        fixture.expectedDeliveryIds.length > 0 &&
        fixture.expectedDeliveryIds.length <= 2 &&
        new Set(fixture.expectedDeliveryIds).size === fixture.expectedDeliveryIds.length &&
        fixture.expectedDeliveryIds.every(
          (id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
        ),
      'Invalid expected durable delivery GUIDs'
    );
  }
  return { inspect, startedAt: inspect ? fixture.startedAt : new Date().toISOString() };
}

async function issueClient({ fixture, inspect, appRequest, timeoutMs }) {
  const app = await appRequest('/app');
  assert(
    /^[a-z0-9-]+$/.test(app.slug) && app.events?.includes('issues'),
    'App issues subscription required'
  );
  const installation = await appRequest(`/app/installations/${fixture.installationId}`);
  assert(
    installation.suspended_at === null && installation.permissions?.issues === 'write',
    'Active issues-write installation required'
  );
  const issuesPermission = inspect ? 'read' : 'write';
  const credentials = await appRequest(
    `/app/installations/${fixture.installationId}/access_tokens`,
    'POST',
    {
      repository_ids: [fixture.repositoryId],
      permissions: { issues: issuesPermission },
    }
  );
  assert(
    typeof credentials.token === 'string' && credentials.token.length > 0,
    'Installation token required'
  );
  assert(
    credentials.permissions?.issues === issuesPermission &&
      Object.entries(credentials.permissions).every(
        ([name, value]) => name === 'issues' || (name === 'metadata' && value === 'read')
      ),
    'Installation token scope mismatch'
  );
  const request = async (path, method, body) => {
    const response = await fetch(`https://api.github.com${path}`, {
      method: method ?? 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${credentials.token}`,
        'X-GitHub-Api-Version': '2026-03-10',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    assert(response.ok, 'GitHub fixture request failed');
    return response.json();
  };
  const scope = await request('/installation/repositories?per_page=100');
  assert(
    scope.total_count === 1 &&
      scope.repositories?.length === 1 &&
      scope.repositories[0].id === fixture.repositoryId &&
      scope.repositories[0].full_name === fixture.repository,
    'Installation repository scope mismatch'
  );
  const prefix = `/repos/${fixture.repository}`;
  const repository = await request(prefix);
  assert(
    repository.id === fixture.repositoryId &&
      repository.full_name === fixture.repository &&
      repository.has_issues === true &&
      repository.archived === false,
    'Repository identity/issues mismatch'
  );
  return { request, prefix, app };
}

function ownedIssue(fixture, app, body) {
  return (issue) =>
    Number.isSafeInteger(issue?.number) &&
    issue.number > 0 &&
    issue.title === fixture.marker &&
    issue.body === body &&
    !issue.pull_request &&
    issue.user?.login === `${app.slug}[bot]` &&
    issue.user?.type === 'Bot' &&
    issue.html_url === `https://github.com/${fixture.repository}/issues/${issue.number}`;
}

async function createOrInspectIssue({ fixture, inspect, request, prefix, owned, startedAt, body }) {
  let issue;
  if (inspect) {
    issue = await request(`${prefix}/issues/${fixture.issueNumber}`);
    assert(owned(issue) && issue.state === 'closed', 'Owned closed issue required');
  } else {
    console.log(
      JSON.stringify({
        githubOriginatedFixturePlanned: true,
        marker: fixture.marker,
        repository: fixture.repository,
        startedAt,
      })
    );
    // No POST retry: a transport failure can mean GitHub already created the issue.
    try {
      issue = await request(`${prefix}/issues`, 'POST', { title: fixture.marker, body });
    } catch {
      /* reconcile below */
    }
    if (!owned(issue)) {
      // One bounded page, exact UUID marker, exact body and expected App identity.
      // An ambiguous/missing match is an explicit cleanup failure, never permission
      // to close an unrelated issue or blindly create a replacement.
      const candidates = await request(
        `${prefix}/issues?state=all&sort=created&direction=desc&per_page=100`
      );
      assert(Array.isArray(candidates), 'cleanupRequired: issue reconciliation failed');
      const matches = candidates.filter(owned);
      assert(matches.length === 1, 'cleanupRequired: no unique owned issue');
      [issue] = matches;
    }
  }
  return issue;
}

async function closeFixtureIssue({ fixture, inspect, request, prefix, owned, issue, startedAt }) {
  const evidence = {
    githubOriginatedFixture: true,
    marker: fixture.marker,
    repository: fixture.repository,
    issueNumber: issue.number,
    issueUrl: issue.html_url,
    startedAt,
    closed: inspect,
  };
  // Emit the nonsecret identity before cleanup, so even a failed close is actionable.
  console.log(JSON.stringify(evidence));
  if (!inspect) {
    try {
      await request(`${prefix}/issues/${issue.number}`, 'PATCH', { state: 'closed' });
      const closed = await request(`${prefix}/issues/${issue.number}`);
      assert(owned(closed) && closed.state === 'closed', 'Issue closure not confirmed');
      evidence.closed = true;
    } catch {
      throw new Error('cleanupRequired: owned issue closure unconfirmed');
    }
  }
  console.log(JSON.stringify(evidence));
}

async function observeDelivery({ fixture, appRequest, issue, startedAt }) {
  // GUIDs come from the operator's durable-intake evidence. GitHub documents its
  // numeric delivery IDs as int64, so never route through a lossy JS number or
  // read delivery-detail payloads/headers just to correlate already-known GUIDs.
  const expected = fixture.expectedDeliveryIds;
  if (!expected) {
    console.log(
      JSON.stringify({
        githubOriginatedDeliveryPending: true,
        marker: fixture.marker,
        issueNumber: issue.number,
      })
    );
    return;
  }
  const deliveries = await appRequest('/app/hook/deliveries?per_page=100');
  assert(Array.isArray(deliveries), 'Invalid GitHub delivery list');
  const matching = deliveries.filter(
    (item) =>
      expected.includes(item.guid) &&
      item.event === 'issues' &&
      item.installation_id === fixture.installationId &&
      item.repository_id === fixture.repositoryId &&
      item.delivered_at >= startedAt
  );
  for (const deliveryId of expected) {
    const matches = matching.filter((item) => item.guid === deliveryId);
    if (matches.length !== 1) {
      console.log(
        JSON.stringify({
          githubOriginatedDeliveryPending: true,
          deliveryId,
          issueNumber: issue.number,
        })
      );
      continue;
    }
    const [delivery] = matches;
    assert(
      Number.isInteger(delivery.status_code) &&
        delivery.status_code >= 100 &&
        delivery.status_code <= 599,
      'Invalid GitHub response status'
    );
    assert(typeof delivery.action === 'string', 'Invalid GitHub event action');
    console.log(
      JSON.stringify({
        githubOriginatedDelivery: true,
        deliveryId,
        event: 'issues',
        action: delivery.action,
        issueNumber: issue.number,
        status: delivery.status_code,
      })
    );
  }
}

export async function runGitHubOriginatedAudit({ fixture, environment, appRequest, timeoutMs }) {
  const { inspect, startedAt } = validateFixture(fixture, environment);
  const { request, prefix, app } = await issueClient({ fixture, inspect, appRequest, timeoutMs });
  const body = `Bounded staging webhook intake verification: ${fixture.marker}`;
  const owned = ownedIssue(fixture, app, body);
  const issue = await createOrInspectIssue({
    fixture,
    inspect,
    request,
    prefix,
    owned,
    startedAt,
    body,
  });
  await closeFixtureIssue({ fixture, inspect, request, prefix, owned, issue, startedAt });
  await observeDelivery({ fixture, appRequest, issue, startedAt });
}
