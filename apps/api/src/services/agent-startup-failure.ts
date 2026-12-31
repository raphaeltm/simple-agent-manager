/** Runtime protocol code from vm-agent server.go agentStartupFailedStopReason.
 * A session launched as fresh (Instant, or a first launch on an own machine) failed to start.
 * A repeated start can send it too, so it does not say that no prompt ever ran.
 * The code alone never grants preservation authority: only a verified callback
 * naming the actual failed agent may mint a scoped startup sleep intent.
 */
export const AGENT_START_FAILED = 'agent_start_failed';
