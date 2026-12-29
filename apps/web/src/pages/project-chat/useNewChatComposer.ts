/**
 * The new-chat composer's state and its one start path: message, profile choice, skill,
 * attachments, per-chat options and the request that starts the chat (Instant or task).
 *
 * Shared by the project chat page and the Project Overview's task box, so both start work
 * the same way. The start returns what it created and leaves navigation to the caller: the
 * chat page opens the new chat, the Overview stays put and shows a receipt.
 */
import { hasByocComputeCredential, resolveResourceReservation } from '@simple-agent-manager/shared';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { selectProfileId } from '../../components/project-chat/profile-picker/model';
import {
  deserializeResourceRequirements,
  hasAnyResourceValue,
  toResourceRequirements,
} from '../../components/resource-requirements';
import { useAgentCatalog } from '../../hooks/useAgentCatalog';
import { useCredentials } from '../../hooks/useCredentials';
import { useQueryScope } from '../../hooks/useQueryScope';
import { useTrialStatus } from '../../hooks/useTrialStatus';
import { getTranscribeApiUrl, startInstantChatSession, submitTask } from '../../lib/api';
import { useProjectContext } from '../ProjectContext';
import {
  buildBaseSubmitRequest,
  getCompletedAttachmentRefs,
  withAttachmentRefs,
} from './submitRequest';
import type { PendingDerived } from './types';
import { DEFAULT_ATTACHMENT_MESSAGE, useAttachments } from './useAttachments';
import { useComposerOverrides } from './useComposerOverrides';
import { useNewChatDefaults } from './useNewChatDefaults';
import { useProfileChoice } from './useProfileChoice';
import { useProjectSkills } from './useProjectSkills';

/** What a successful start created. */
export type NewChatStart =
  | { kind: 'instant'; sessionId: string; message: string; profileId: string }
  | {
      kind: 'task';
      sessionId: string;
      taskId: string;
      branchName: string;
      message: string;
      profileId: string;
    };

export function useNewChatComposer() {
  const projectContext = useProjectContext();
  const { projectId } = projectContext;
  const queryScope = useQueryScope();

  // Credentials, platform compute availability, the agent catalog and agent profiles all come
  // from shared TanStack queries, so the settings pages and onboarding reuse the same reads.
  // Only for preloading the provider catalog. The server decides placement, including the
  // project's accounts and registered machines, which neither of these reads can see.
  const { credentials } = useCredentials(queryScope);
  const { platformCompute } = useTrialStatus(queryScope);
  const hasUserCloudCredentials = hasByocComputeCredential(credentials);
  const hasCloudCredentials = hasUserCloudCredentials || platformCompute;

  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const { agents: agentCatalog } = useAgentCatalog(queryScope);
  const configuredAgents = useMemo(
    () => agentCatalog.filter((agent) => agent.configured && agent.supportsAcp),
    [agentCatalog]
  );
  const [selectedAgentType, setSelectedAgentType] = useState<string | null>(null);

  // Fill in a default agent type once one is available, never overriding a choice
  // (`.claude/rules/06-technical-patterns.md`, interaction-effect analysis).
  useEffect(() => {
    const firstAgent = configuredAgents[0];
    if (!firstAgent) return;
    setSelectedAgentType((current) => current ?? firstAgent.id);
  }, [configuredAgents]);

  // Profiles, the person's picker state and pre-selection, the picker sheet and the
  // inline create-profile wizard.
  const projectJson = projectContext.project?.resourceRequirementsJson;
  const projectOs = useMemo(
    () => deserializeResourceRequirements(projectJson).requiredOs,
    [projectJson]
  );
  const profileChoice = useProfileChoice({
    projectId,
    projectOs,
    projectDetailsPending: Boolean(projectContext.isSavedCopy),
    queryScope,
    configuredAgents,
    selectedAgentType,
  });
  const {
    agentProfiles,
    selectedProfileId,
    openProfileWizard,
    profilePicker: { picker: profilePickerInput, refresh: refreshProfilePicker },
  } = profileChoice;
  const { skills, selectedSkillId, setSelectedSkillId } = useProjectSkills(projectId);
  const profileJson = agentProfiles.find(
    (p) => p.id === selectedProfileId
  )?.resourceRequirementsJson;
  const skillJson = skills.find((s) => s.id === selectedSkillId)?.resourceRequirementsJson;
  // Preview only. The server resolves the current defaults at submission.
  const inheritedOs = useMemo(() => {
    const osLayer = (json?: string | null) => {
      const { requiredOs } = deserializeResourceRequirements(json);
      return requiredOs ? { requiredOs } : undefined;
    };
    return resolveResourceReservation({
      skill: osLayer(skillJson),
      agentProfile: osLayer(profileJson),
      project: projectOs ? { requiredOs: projectOs } : undefined,
    }).requiredOs;
  }, [skillJson, profileJson, projectOs]);

  const attachments = useAttachments(projectId, setSubmitError);

  const {
    workspaceProfile: selectedWorkspaceProfile,
    devcontainerConfigName: selectedDevcontainerConfigName,
  } = useNewChatDefaults(projectContext);
  const selectedTaskMode = selectedWorkspaceProfile === 'lightweight' ? 'conversation' : 'task';

  // Per-chat resource, model and effort overrides — blank fields inherit from profile/project
  const overrides = useComposerOverrides(projectId);
  const { taskResourceReqs, resetComposerOverrides, validateTaskResources, agentOverrideFields } =
    overrides;

  const transcribeApiUrl = useMemo(() => getTranscribeApiUrl(), []);

  const resolveProfileIdForSubmit = useCallback(async () => {
    if (selectedProfileId) return selectedProfileId;
    if (configuredAgents.length === 0) {
      setSubmitError('Add an agent in Settings before starting a chat.');
      return null;
    }
    if (agentProfiles.length > 0) {
      // Sent before the picker state arrived: same default rule, without waiting for it.
      const fallback = profilePickerInput.status === 'ready' ? profilePickerInput : null;
      return selectProfileId(null, agentProfiles, fallback ?? { status: 'unavailable' });
    }

    openProfileWizard();
    setSubmitError('Create a profile before sending your first message.');
    return null;
  }, [
    agentProfiles,
    configuredAgents.length,
    openProfileWizard,
    profilePickerInput,
    selectedProfileId,
  ]);

  /**
   * Start a chat from the composer. Returns what it created, after clearing the composer, or
   * null when it refused or failed (the reason is in `submitError`). Never navigates.
   */
  const startNewChat = async (
    pendingDerived: PendingDerived | null
  ): Promise<NewChatStart | null> => {
    const trimmed =
      message.trim() || (attachments.chatAttachments.length > 0 ? DEFAULT_ATTACHMENT_MESSAGE : '');
    if (!trimmed) return null;
    if (attachments.chatAttachments.some((a) => a.status !== 'complete')) {
      setSubmitError('Please wait for file uploads to complete');
      return null;
    }
    setSubmitError(null);

    // Validate resource overrides before dispatch and surface per-field errors
    if (!validateTaskResources()) {
      setSubmitError('Fix resource requirement errors before sending');
      return null;
    }
    const hasResources = hasAnyResourceValue(taskResourceReqs);

    setSubmitting(true);
    try {
      const submitProfileId = await resolveProfileIdForSubmit();
      if (!submitProfileId) return null;

      const selectedProfile =
        agentProfiles.find((profile) => profile.id === submitProfileId) ?? null;
      const selectedSkill = selectedSkillId
        ? (skills.find((skill) => skill.id === selectedSkillId) ?? null)
        : null;
      const attachmentRefs = getCompletedAttachmentRefs(attachments.chatAttachments);
      const selectedRuntime = selectedSkill?.runtime ?? selectedProfile?.runtime ?? null;
      const agentFields = agentOverrideFields(selectedProfile, selectedSkill);
      const requiresTaskSubmission = attachmentRefs.length > 0;
      // Only submitTask can carry explicit overrides, including Any over inherited macOS.
      const useInstantSession =
        selectedRuntime === 'cf-container' && !requiresTaskSubmission && !hasResources;

      let start: NewChatStart;
      if (useInstantSession) {
        const result = await startInstantChatSession(projectId, {
          message: trimmed,
          agentProfileId: submitProfileId,
          skillId: selectedSkillId ?? undefined,
          parentTaskId: pendingDerived?.parentTaskId || undefined,
          ...agentFields,
        });
        start = {
          kind: 'instant',
          sessionId: result.sessionId,
          message: trimmed,
          profileId: submitProfileId,
        };
      } else {
        const baseRequest = buildBaseSubmitRequest({
          message: trimmed,
          agentProfileId: submitProfileId,
          skillId: selectedSkillId,
          selectedAgentType,
          selectedResourceRequirements: toResourceRequirements(taskResourceReqs),
          selectedWorkspaceProfile,
          selectedDevcontainerConfigName,
          selectedTaskMode,
          pendingDerived,
        });
        const result = await submitTask(
          projectId,
          withAttachmentRefs({ ...baseRequest, ...agentFields }, attachmentRefs)
        );
        start = {
          kind: 'task',
          sessionId: result.sessionId,
          taskId: result.taskId,
          branchName: result.branchName,
          message: trimmed,
          profileId: submitProfileId,
        };
      }
      setMessage('');
      attachments.clearAttachments();
      // Per-chat overrides belong to the chat just started.
      resetComposerOverrides();
      void refreshProfilePicker();
      return start;
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Failed to start task');
      return null;
    } finally {
      setSubmitting(false);
    }
  };

  return {
    projectId,
    message,
    setMessage,
    submitting,
    submitError,
    setSubmitError,
    startNewChat,
    configuredAgents,
    profileChoice,
    skills,
    selectedSkillId,
    setSelectedSkillId,
    attachments,
    hasCloudCredentials,
    inheritedOs,
    overrides,
    transcribeApiUrl,
  };
}

export type NewChatComposer = ReturnType<typeof useNewChatComposer>;
