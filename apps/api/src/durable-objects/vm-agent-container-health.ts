/**
 * Whether the vm-agent in a container answers at all. `GET /health` takes no lock in the agent
 * (`handleHealth`, packages/vm-agent/internal/server/routes.go), so it answers while a long request
 * is still being worked on. The direct port, unlike the SDK's `containerFetch`, never starts a
 * container.
 */
export async function vmAgentAnswers(
  container: DurableObjectState['container'],
  port: number,
  timeoutMs: number
): Promise<boolean> {
  if (!container?.running) return false;
  try {
    const response = await container
      .getTcpPort(port)
      .fetch(`http://localhost:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
}
