import type {
  AgentEffort,
  AgentProfile,
  AgentProfileRuntime,
  CreateAgentProfileRequest,
  UpdateAgentProfileRequest,
} from '@simple-agent-manager/shared';
import {
  AGENT_CATALOG,
  DEFAULT_AGENT_EFFORT,
  DEFAULT_GITHUB_CLI_POLICY,
  getSupportedEffortsForAgent,
  isAgentEffortSupported,
} from '@simple-agent-manager/shared';
import { Button, Dialog, Input, Textarea } from '@simple-agent-manager/ui';
import { type FC, useEffect, useRef, useState } from 'react';

import { AgentModelAccessField } from '../agent-models/AgentModelAccessField';
import { ModelSelect } from '../ModelSelect';
import {
  deserializeResourceRequirements,
  EMPTY_RESOURCE_STATE,
  hasValidationErrors,
  type ResourceRequirementsFormState,
  type ResourceValidationErrors,
  serializeResourceRequirements,
  validateResourceState,
} from '../resource-requirements';
import { GitHubCliPolicyFields } from './GitHubCliPolicyFields';
import { DEFAULT_AGENT_TYPE, EFFORT_LABELS, PERMISSION_MODES } from './profile-form-options';
import {
  agentSettingsSummary,
  executionSummary,
  infraSummary,
  policySummary,
} from './profile-form-summaries';
import { ProfileAccountFormSection } from './ProfileAccountFormSection';
import { Section, SelectField } from './ProfileFormPrimitives';
import { ProfileInfrastructureFields } from './ProfileInfrastructureFields';
import { ProfileRuntimeSection } from './ProfileRuntimeSection';

interface ProfileFormDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** If provided, the form is in edit mode. Otherwise create mode. */
  profile?: AgentProfile | null;
  onSave: (data: CreateAgentProfileRequest | UpdateAgentProfileRequest) => Promise<void>;
  /** Required for loading profile runtime assets in edit mode. */
  projectId: string;
}

/** Opening an Instant profile and choosing Instant apply the same VM resets. */
function runtimeFields(runtime: string, resources: ResourceRequirementsFormState) {
  if (runtime !== 'cf-container') return { runtime };
  return {
    runtime,
    vmSizeOverride: '',
    resourceReqs: {
      ...EMPTY_RESOURCE_STATE,
      requiredOs: resources.requiredOs,
      ...(resources.storedFieldErrors?.requiredOs && {
        storedFieldErrors: { requiredOs: resources.storedFieldErrors.requiredOs },
        _rawInvalidFields: { requiredOs: resources._rawInvalidFields?.requiredOs },
      }),
    },
    workspaceProfile: 'lightweight',
    devcontainerConfigName: '',
    taskMode: 'conversation',
  };
}

function profileDraft(profile?: AgentProfile | null) {
  const resourceReqs = deserializeResourceRequirements(profile?.resourceRequirementsJson);
  return {
    name: profile?.name ?? '',
    description: profile?.description ?? '',
    agentType: profile?.agentType ?? DEFAULT_AGENT_TYPE,
    model: profile?.model ?? '',
    effort: profile?.effort ?? DEFAULT_AGENT_EFFORT,
    permissionMode: profile?.permissionMode ?? '',
    systemPromptAppend: profile?.systemPromptAppend ?? '',
    maxTurns: profile?.maxTurns?.toString() ?? '',
    timeoutMinutes: profile?.timeoutMinutes?.toString() ?? '',
    vmSizeOverride: profile?.vmSizeOverride ?? '',
    resourceReqs,
    workspaceProfile: profile?.workspaceProfile ?? '',
    devcontainerConfigName: profile?.devcontainerConfigName ?? '',
    taskMode: profile?.taskMode ?? '',
    githubCliPolicy: profile?.githubCliPolicy ?? DEFAULT_GITHUB_CLI_POLICY,
    agentModels: profile?.agentModels ?? null,
    ...runtimeFields(profile?.runtime ?? '', resourceReqs),
  };
}

export const ProfileFormDialog: FC<ProfileFormDialogProps> = ({
  isOpen,
  onClose,
  profile,
  onSave,
  projectId,
}) => {
  const isEdit = !!profile;

  const [draft, setDraft] = useState(() => profileDraft());
  const update = (patch: Partial<typeof draft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const {
    name,
    description,
    agentType,
    model,
    effort,
    permissionMode,
    systemPromptAppend,
    maxTurns,
    timeoutMinutes,
    runtime,
    vmSizeOverride,
    resourceReqs,
    workspaceProfile,
    devcontainerConfigName,
    taskMode,
    githubCliPolicy,
    agentModels,
  } = draft;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Read the latest row only on open or ID change. Cache refreshes replace
  // the profile object and must leave edits in progress alone.
  const profileRef = useRef(profile);
  useEffect(() => {
    profileRef.current = profile;
  }, [profile]);
  const profileId = profile?.id ?? null;

  useEffect(() => {
    if (isOpen) setDraft(profileDraft(profileRef.current));
    setError(null);
  }, [isOpen, profileId]);

  const effortOptions = getSupportedEffortsForAgent(agentType).map((value) => ({
    value,
    label: EFFORT_LABELS[value],
  }));

  const [resourceErrors, setResourceErrors] = useState<ResourceValidationErrors>({});

  const handleSubmit = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Profile name is required');
      return;
    }

    const resErrors = validateResourceState(resourceReqs);
    if (runtime === 'cf-container' && resourceReqs.requiredOs === 'macos') {
      resErrors.requiredOs = 'Instant runs on Linux. Change the runtime or the required OS.';
    }
    setResourceErrors(resErrors);
    if (hasValidationErrors(resErrors)) {
      setError(resErrors.requiredOs ?? 'Fix resource requirement errors before saving');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const data: CreateAgentProfileRequest = {
        name: trimmedName,
        description: description.trim() || null,
        agentType: agentType || DEFAULT_AGENT_TYPE,
        model: model.trim() || null,
        effort,
        permissionMode: permissionMode || null,
        systemPromptAppend: systemPromptAppend.trim() || null,
        maxTurns: maxTurns ? parseInt(maxTurns, 10) : null,
        timeoutMinutes: timeoutMinutes ? parseInt(timeoutMinutes, 10) : null,
        runtime: runtime ? (runtime as AgentProfileRuntime) : null,
        vmSizeOverride: vmSizeOverride || null,
        resourceRequirementsJson: serializeResourceRequirements(resourceReqs),
        workspaceProfile: workspaceProfile || null,
        devcontainerConfigName:
          workspaceProfile !== 'lightweight' ? devcontainerConfigName.trim() || null : null,
        taskMode: taskMode || null,
        githubCliPolicy: githubCliPolicy.mode === 'custom' ? githubCliPolicy : null,
        agentModels,
      };
      await onSave(data);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save profile');
    } finally {
      setSaving(false);
    }
  };

  const handleResourceReqsChange = (next: ResourceRequirementsFormState) => {
    update({ resourceReqs: next });
    setResourceErrors({});
  };

  return (
    <Dialog isOpen={isOpen} onClose={onClose} maxWidth="lg">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmit();
        }}
      >
        <h2 id="dialog-title" className="text-lg font-semibold text-fg-primary mb-4">
          {isEdit ? 'Edit Profile' : 'Create Agent Profile'}
        </h2>

        {error && (
          <div
            role="alert"
            className="py-2 px-3 mb-3 rounded-sm bg-danger-tint text-danger text-sm"
          >
            {error}
          </div>
        )}

        {/* Name & Description — always visible */}
        <div className="grid gap-3">
          <label className="grid gap-1.5">
            <span className="text-sm text-fg-muted">
              Name <span className="text-danger">*</span>
            </span>
            <Input
              value={name}
              onChange={(e) => update({ name: e.currentTarget.value })}
              placeholder="e.g. Fast Implementer"
              disabled={saving}
            />
          </label>

          <label htmlFor="profile-description" className="grid gap-1.5">
            <span className="text-sm text-fg-muted">Description</span>
            <Textarea
              id="profile-description"
              value={description}
              onChange={(e) => update({ description: e.currentTarget.value })}
              placeholder="What this profile is for. Shown on new-chat cards."
              disabled={saving}
              rows={3}
            />
          </label>
        </div>

        {/* --- Accordion sections --- */}

        <Section
          title="Agent Settings"
          defaultOpen
          summary={agentSettingsSummary(agentType, model, effort, permissionMode, timeoutMinutes)}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <SelectField
              label="Agent Type"
              value={agentType}
              onChange={(type) =>
                setDraft((current) => ({
                  ...current,
                  agentType: type,
                  model: '',
                  effort: isAgentEffortSupported(type, current.effort)
                    ? current.effort
                    : DEFAULT_AGENT_EFFORT,
                }))
              }
              options={AGENT_CATALOG.map((a) => ({ value: a.id, label: a.name }))}
              disabled={saving}
            />

            <div className="grid gap-1.5">
              <label htmlFor="profile-model" className="text-sm text-fg-muted">
                Model
              </label>
              <ModelSelect
                id="profile-model"
                agentType={agentType}
                value={model}
                onChange={(model) => update({ model })}
                disabled={saving}
                placeholder="Select or type a model..."
              />
            </div>

            <SelectField
              label="Effort"
              value={effort}
              onChange={(v) => update({ effort: v as AgentEffort })}
              options={effortOptions}
              disabled={saving}
            />

            <SelectField
              label="Permission Mode"
              value={permissionMode}
              onChange={(permissionMode) => update({ permissionMode })}
              options={PERMISSION_MODES}
              disabled={saving}
            />

            <label className="grid gap-1.5">
              <span className="text-sm text-fg-muted">Timeout (minutes)</span>
              <Input
                type="number"
                value={timeoutMinutes}
                onChange={(e) => update({ timeoutMinutes: e.currentTarget.value })}
                placeholder="Default"
                disabled={saving}
              />
            </label>
          </div>
        </Section>

        {/* My account for this profile (edit mode only; saves on its own) */}
        {isEdit && profile && <ProfileAccountFormSection profile={profile} projectId={projectId} />}

        <Section title="Platform Policy" summary={policySummary(githubCliPolicy)}>
          <GitHubCliPolicyFields
            policy={githubCliPolicy}
            onChange={(githubCliPolicy) => update({ githubCliPolicy })}
            disabled={saving}
          />
        </Section>

        <Section title="Execution" summary={executionSummary(maxTurns, systemPromptAppend)}>
          <label className="grid gap-1.5">
            <span className="text-sm text-fg-muted">Max Turns</span>
            <Input
              type="number"
              value={maxTurns}
              onChange={(e) => update({ maxTurns: e.currentTarget.value })}
              placeholder="Default"
              disabled={saving}
            />
          </label>

          <label className="grid gap-1.5">
            <span className="text-sm text-fg-muted">System Prompt (append)</span>
            <textarea
              value={systemPromptAppend}
              onChange={(e) => update({ systemPromptAppend: e.target.value })}
              placeholder="Additional instructions appended to the system prompt..."
              rows={3}
              disabled={saving}
              className="w-full rounded-md text-fg-primary py-2.5 px-3 resize-y"
            />
          </label>
        </Section>

        <Section
          title="Infrastructure"
          summary={infraSummary(vmSizeOverride, resourceReqs, workspaceProfile, taskMode, runtime)}
        >
          <ProfileInfrastructureFields
            runtime={runtime}
            onRuntimeChange={(value) => {
              update(runtimeFields(value, resourceReqs));
              setResourceErrors({});
            }}
            vmSizeOverride={vmSizeOverride}
            onClearLegacyVmSize={() => update({ vmSizeOverride: '' })}
            resourceReqs={resourceReqs}
            onResourceReqsChange={handleResourceReqsChange}
            resourceErrors={resourceErrors}
            workspaceProfile={workspaceProfile}
            onWorkspaceProfileChange={(workspaceProfile) => update({ workspaceProfile })}
            devcontainerConfigName={devcontainerConfigName}
            onDevcontainerConfigNameChange={(devcontainerConfigName) =>
              update({ devcontainerConfigName })
            }
            taskMode={taskMode}
            onTaskModeChange={(taskMode) => update({ taskMode })}
            disabled={saving}
          />
        </Section>

        <Section
          title="AI Models"
          summary={
            agentModels === null
              ? 'Same as project'
              : `Custom: ${agentModels.length} model${agentModels.length === 1 ? '' : 's'}`
          }
        >
          <AgentModelAccessField
            projectId={projectId}
            ownerLabel="profile"
            value={agentModels}
            onChange={(agentModels) => update({ agentModels })}
            disabled={saving}
          />
        </Section>

        {/* Runtime Environment (edit mode only) */}
        {isEdit && profile && (
          <Section title="Runtime Environment" summary="Env vars and files">
            <ProfileRuntimeSection projectId={projectId} profileId={profile.id} />
          </Section>
        )}

        {/* Actions */}
        <div className="flex gap-2 mt-4 pt-3 border-t border-border-default justify-end">
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" disabled={saving} loading={saving}>
            {isEdit ? 'Save Changes' : 'Create Profile'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
};
