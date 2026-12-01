/** Runtime protocol code from vm-agent server.go agentStartupFailedStopReason.
 * It describes a rejected initial Instant handshake before any prompt ran.
 * The code alone never grants cleanup authority: only the verified callback
 * may pass freshInstantStartupFailure to terminal cleanup.
 */
export const AGENT_START_FAILED = 'agent_start_failed';
