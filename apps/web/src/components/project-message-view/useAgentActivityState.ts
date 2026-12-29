import { useCallback, useState } from 'react';

import type { SessionStateSnapshot } from '../../lib/api';
import type { AgentActivityState } from './types';

/** What the chat knows about its agent's current turn and plan, apart from the session lifecycle. */
export function useAgentActivityState() {
  const [agentActivity, setAgentActivity] = useState<AgentActivityState>('idle');
  const [promptStartedAt, setPromptStartedAt] = useState<number | null>(null);
  // Whether the agent's adapter can take a message mid-turn. Null until the VM agent says;
  // older VM agents never do, so null keeps Steer on offer as before.
  const [steeringSupported, setSteeringSupported] = useState<boolean | null>(null);
  // Whether the chat is coming back from a restart of its VM agent. Every agent start reports
  // `recovering` (a wake, a first start), so only the restart report's marker says "restarting".
  const [agentRestarting, setAgentRestarting] = useState(false);
  const clearActivity = useCallback(() => {
    setAgentActivity('idle');
    setPromptStartedAt(null);
    setAgentRestarting(false);
  }, []);
  const [currentPlan, setCurrentPlan] = useState<SessionStateSnapshot['currentPlan']>(null);
  // Every state snapshot (load, fallback poll, activity verification) also carries the
  // agent's steering capability; a snapshot without it leaves the known value alone.
  const hydratePlan = useCallback((s: SessionStateSnapshot | null | undefined) => {
    if (!s) return;
    setCurrentPlan(s.currentPlan ?? null);
    if (typeof s.steeringSupported === 'boolean') setSteeringSupported(s.steeringSupported);
  }, []);
  return {
    agentActivity,
    setAgentActivity,
    promptStartedAt,
    setPromptStartedAt,
    steeringSupported,
    setSteeringSupported,
    agentRestarting,
    setAgentRestarting,
    clearActivity,
    currentPlan,
    setCurrentPlan,
    hydratePlan,
  };
}
