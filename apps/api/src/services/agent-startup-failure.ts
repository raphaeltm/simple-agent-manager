/** Runtime protocol code from vm-agent server.go agentStartupFailedStopReason.
 * It describes a rejected initial Instant handshake before any prompt ran.
 * The code alone never grants preservation authority: only a verified callback
 * naming the actual failed agent may mint a scoped startup sleep intent.
 */
export const AGENT_START_FAILED = 'agent_start_failed';
