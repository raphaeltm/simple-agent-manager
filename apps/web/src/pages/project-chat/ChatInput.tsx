import type { SlashCommand } from '@simple-agent-manager/acp-client';
import type { UpdateAgentProfileRequest } from '@simple-agent-manager/shared';
import { paneClassName } from '@simple-agent-manager/ui';
import { Paperclip } from 'lucide-react';
import type { ReactNode } from 'react';
import { useEffect, useId, useRef, useState } from 'react';

import { ProfileFormDialog } from '../../components/agent-profiles/ProfileFormDialog';
import {
  activeChatAgentOverrides,
  chatAgentDefaults,
  ComposerOptionsButton,
  composerOptionsCount,
  ComposerOptionsPanel,
  type ComposerOptionsValue,
  ProfilePickerSheet,
  ProfileToControl,
  type ProfileUsage,
  ProfileUsageNudge,
  RunAccountButton,
  RunAccountPanel,
  usageEntry,
  useRunAccounts,
  withChatAccount,
} from '../../components/project-chat/profile-picker';
import {
  effectiveChatAgent,
  EMPTY_CHAT_AGENT_OVERRIDES,
} from '../../components/project-chat/profile-picker/agent-overrides';
import { agentLabel } from '../../components/project-chat/profile-picker/model';
import { ProjectChatComposer } from '../../components/project-chat/ProjectChatComposer';
import { hasValidationErrors } from '../../components/resource-requirements';
import { useIsMobile } from '../../hooks/useIsMobile';
import { getComposerPlaceholder } from './profileWizardHelpers';
import { NoAgentsNotice, NoProfilesGate, ProfileWizardPanel } from './ProfileWizardPanel';
import type { NewChatComposer } from './useNewChatComposer';
import { useSoleAgentQuickStart } from './useSoleAgentQuickStart';

type ChatInputProps = Readonly<{
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  submitting: boolean;
  error: string | null;
  placeholder: string;
  composer: Pick<
    NewChatComposer,
    | 'projectId'
    | 'transcribeApiUrl'
    | 'configuredAgents'
    | 'profileChoice'
    | 'inheritedOs'
    | 'skills'
    | 'selectedSkillId'
    | 'setSelectedSkillId'
    | 'overrides'
    | 'attachments'
  >;
  /** What's left on each profile's account; null while loading. */
  profileUsages?: ReadonlyMap<string, ProfileUsage> | null;
  slashCommands?: SlashCommand[];
  /** One line above the box, e.g. the Overview's "Started: … · Open chat" receipt. */
  receipt?: ReactNode;
  /**
   * Fold the To row away while the box is empty and nothing in it has focus, so an idle
   * composer is one row (the Overview on a phone). It unfolds on focus or once typed into.
   */
  collapseToolbarWhenIdle?: boolean;
  /** Focus the text box on mount (default true). */
  focusOnMount?: boolean;
  /** Accessible name for the text box when the placeholder alone is not enough. */
  inputLabel?: string;
}>;

/**
 * The new-chat composer: one toolbar row (who the chat goes to, attach, options) above
 * the message box. Profiles are picked in a sheet or from the cards above, not from a
 * wall of chips (idea 01M5EW9H86VD88S7E3WWA1D9X1).
 */
export function ChatInput({
  value,
  onChange,
  onSubmit,
  submitting,
  error,
  placeholder,
  composer,
  profileUsages,
  slashCommands,
  receipt,
  collapseToolbarWhenIdle = false,
  focusOnMount = true,
  inputLabel,
}: ChatInputProps) {
  const {
    transcribeApiUrl,
    projectId,
    configuredAgents: agents,
    profileChoice,
    skills,
    selectedSkillId,
    overrides,
    attachments,
  } = composer;
  const {
    agentProfiles,
    profilesLoading,
    selectedProfileId,
    profilePicker,
    profileSheet,
    profileWizard,
    suggestProfileName,
  } = profileChoice;
  const { taskResourceReqs, taskResourceErrors, agentOverrides, setAgentOverrides } = overrides;
  const { chatAttachments, chatFileInputRef, chatUploading } = attachments;
  const isMobile = useIsMobile();
  // Unfolded by any touch or focus inside the composer. Folded again by a tap outside it or a
  // completed send, never by blur: iOS Safari does not focus tapped buttons, so a blur would
  // fold the To row away between the touch and the click that was meant for it.
  const [unfolded, setUnfolded] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const [editProfileOpen, setEditProfileOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const hasResourceErrors = hasValidationErrors(taskResourceErrors);

  const selectedProfile = selectedProfileId
    ? (agentProfiles.find((p) => p.id === selectedProfileId) ?? null)
    : null;
  const needsProfileBeforeSubmit =
    !profilesLoading && agentProfiles.length === 0 && agents.length >= 1;
  const noAgents = agents.length === 0;
  const inputDisabled =
    noAgents || needsProfileBeforeSubmit || profileWizard.open || Boolean(profilesLoading);
  const showToolbar = !inputDisabled && agentProfiles.length > 0;
  const quickStart = useSoleAgentQuickStart({
    agents,
    suggestProfileName,
    onCreate: profileChoice.createDefaultChatProfile,
    instantAvailable: profileWizard.projectOs === 'macos' ? false : profileWizard.instantAvailable,
    inputDisabled,
    containerRef,
  });
  const composerPlaceholder = getComposerPlaceholder({
    noAgents,
    needsProfileBeforeSubmit,
    quickStartOffered: Boolean(quickStart),
    wizardOpen: profileWizard.open,
    placeholder,
  });
  const selectedSkill = selectedSkillId
    ? (skills.find((skill) => skill.id === selectedSkillId) ?? null)
    : null;
  const agentDefaults = chatAgentDefaults(selectedProfile, selectedSkill);
  const effectiveAgent = effectiveChatAgent(agentDefaults, agentOverrides);
  // Usage belongs to the account the profile's agent resolves to. A skill or Chat option
  // that switches the agent runs on a different account, so the profile's usage would lie.
  const selectedUsage =
    selectedProfile &&
    (!effectiveAgent.agentType || effectiveAgent.agentType === selectedProfile.agentType)
      ? usageEntry(profileUsages, selectedProfile.id)
      : undefined;
  // Overrides belong to the agent they were picked for: a profile or skill that switches the
  // agent clears them, so switching back starts from that agent's defaults again.
  const effectiveAgentType = agentDefaults.agentType;
  useEffect(() => {
    if (
      agentOverrides.agentType &&
      effectiveAgentType &&
      agentOverrides.agentType !== effectiveAgentType
    ) {
      setAgentOverrides(EMPTY_CHAT_AGENT_OVERRIDES);
    }
  }, [agentOverrides.agentType, effectiveAgentType, setAgentOverrides]);
  // The account this chat runs on: one chosen for this chat (beside To, or from the nudge),
  // else the profile's. The ring and the nudge follow it.
  const runAccounts = useRunAccounts(effectiveAgentType, showToolbar && Boolean(profileUsages));
  const chosenAccountId = activeChatAgentOverrides(agentOverrides, effectiveAgentType).accountId;
  const chosenAccount = chosenAccountId
    ? (runAccounts?.find((account) => account.id === chosenAccountId) ?? null)
    : null;
  const runUsage = chosenAccount ? chosenAccount.usage : selectedUsage;
  const profileAccountId = selectedUsage?.accountId ?? null;
  const accountButtonRef = useRef<HTMLButtonElement>(null);
  const closeAccounts = () => {
    setAccountsOpen(false);
    // The list (or the nudge button) that had focus unmounts: return it to the trigger.
    requestAnimationFrame(() => accountButtonRef.current?.focus());
  };
  const chooseAccount = (accountId: string | null) => {
    if (!effectiveAgentType) return;
    // Choosing the profile's own account is no choice at all: send nothing, inherit.
    const next = accountId && accountId !== profileAccountId ? accountId : null;
    setAgentOverrides(withChatAccount(agentOverrides, effectiveAgentType, next));
    closeAccounts();
  };
  // A chosen account that was paused or removed since is dropped, not sent to be refused.
  useEffect(() => {
    if (runAccounts && chosenAccountId && !chosenAccount && effectiveAgentType) {
      setAgentOverrides(withChatAccount(agentOverrides, effectiveAgentType, null));
    }
  }, [
    runAccounts,
    chosenAccountId,
    chosenAccount,
    effectiveAgentType,
    agentOverrides,
    setAgentOverrides,
  ]);
  // What the profile runs on when it is not one of your accounts: the platform, or nothing.
  const profileAccountLabel =
    selectedUsage?.accountLabel ??
    (selectedUsage?.state === 'platform'
      ? 'SAM platform'
      : selectedUsage?.state === 'none'
        ? 'No account'
        : null);
  const runAccountLabel = chosenAccount?.label ?? profileAccountLabel;
  // Worth showing when there is a choice to make: another account than the profile's.
  const otherAccounts = (runAccounts ?? []).filter((account) => account.id !== profileAccountId);
  const showAccountControl = Boolean(
    runAccounts && runAccountLabel && (otherAccounts.length > 0 || chosenAccount)
  );
  const accountsPanelId = useId();
  const options: ComposerOptionsValue = {
    inheritedOs: composer.inheritedOs,
    instant: (selectedSkill?.runtime ?? selectedProfile?.runtime) === 'cf-container',
    skills,
    selectedSkillId,
    onSkillChange: composer.setSelectedSkillId,
    taskResourceReqs,
    onTaskResourceReqsChange: overrides.setTaskResourceReqs,
    taskResourceErrors,
    onTaskResourceErrorsClear: () => overrides.setTaskResourceErrors({}),
    agentDefaults,
    agentOverrides,
    onAgentOverridesChange: setAgentOverrides,
    disabled: submitting,
  };
  const showOptions = optionsOpen || hasResourceErrors;
  const optionsPanelId = useId();
  // Folded only while there is nothing to show: no text, no files, no open panel or sheet.
  const idle =
    value.length === 0 &&
    chatAttachments.length === 0 &&
    !unfolded &&
    !showOptions &&
    !accountsOpen &&
    !profileSheet.open;
  const toolbarVisible = showToolbar && !(collapseToolbarWhenIdle && idle);
  useEffect(() => {
    if (!collapseToolbarWhenIdle || !unfolded) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node | null)) setUnfolded(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [collapseToolbarWhenIdle, unfolded]);
  // A send that cleared the box is done with it: fold, and let go of the focus it held (the
  // Send button is disabled once the box is empty, and a disabled button never blurs).
  const wasSubmitting = useRef(submitting);
  useEffect(() => {
    const sent = wasSubmitting.current && !submitting && value.length === 0;
    wasSubmitting.current = submitting;
    if (!sent || !collapseToolbarWhenIdle) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && containerRef.current?.contains(active)) active.blur();
    setUnfolded(false);
  }, [submitting, value, collapseToolbarWhenIdle]);

  return (
    // The new-chat message box is a SAM Glass slab, like the follow-up composer in a chat.
    <div
      ref={containerRef}
      className={`${paneClassName('slab')} shrink-0 px-3 py-3 md:px-4`}
      onFocus={() => setUnfolded(true)}
      onPointerDown={() => setUnfolded(true)}
    >
      {receipt}
      {error && (
        <div role="alert" className="p-2 px-3 mb-2 rounded-sm bg-danger-tint text-danger text-xs">
          {error}
        </div>
      )}

      {noAgents && <NoAgentsNotice projectId={projectId} />}

      {needsProfileBeforeSubmit && !profileWizard.open && (
        <NoProfilesGate onStartWizard={profileChoice.openProfileWizard} quickStart={quickStart} />
      )}

      {profileWizard.open && (
        <ProfileWizardPanel
          agents={agents}
          profileWizard={profileWizard}
          onCloseProfileWizard={profileChoice.closeProfileWizard}
          onUpdateProfileWizard={profileChoice.updateProfileWizard}
          onCreateProfileFromWizard={profileChoice.createProfileFromWizard}
          suggestProfileName={suggestProfileName}
        />
      )}

      {toolbarVisible && showOptions && (
        <ComposerOptionsPanel id={optionsPanelId} options={options} compact={isMobile} />
      )}

      {toolbarVisible && accountsOpen && showAccountControl && runAccounts && (
        <RunAccountPanel
          id={accountsPanelId}
          accounts={runAccounts}
          selectedId={chosenAccount?.id ?? null}
          profileAccountId={profileAccountId}
          profileAccountLabel={profileAccountLabel}
          agentName={effectiveAgentType ? agentLabel(effectiveAgentType) : 'agent'}
          profileName={selectedProfile?.name ?? null}
          disabled={submitting}
          onSelect={chooseAccount}
          onClose={closeAccounts}
        />
      )}

      {/* While the account list is open it is the place to choose; the nudge would repeat it. */}
      {toolbarVisible && selectedProfile && profileUsages && !accountsOpen && (
        <ProfileUsageNudge
          usage={runUsage}
          profileUsage={selectedUsage}
          accounts={runAccounts}
          chosenAccount={chosenAccount}
          onChooseAccount={chooseAccount}
          disabled={submitting}
        />
      )}

      {toolbarVisible && (
        <div className="mb-2 flex items-center gap-2">
          {/* The account wraps under To when the toolbar is narrow (a phone). */}
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <div className="@container min-w-[9rem] flex-1">
              <ProfileToControl
                profile={selectedProfile}
                effective={effectiveAgent}
                usage={runUsage}
                loading={profilePicker.picker.status === 'loading'}
                disabled={submitting}
                onOpen={profileChoice.openProfileSheet}
              />
            </div>
            {showAccountControl && runAccountLabel && (
              <RunAccountButton
                buttonRef={accountButtonRef}
                label={runAccountLabel}
                chosen={Boolean(chosenAccount)}
                open={accountsOpen}
                panelId={accountsPanelId}
                disabled={submitting}
                onToggle={() => setAccountsOpen((open) => !open)}
              />
            )}
          </div>
          <button
            type="button"
            onClick={() => chatFileInputRef.current?.click()}
            disabled={submitting || chatUploading}
            aria-label="Attach files to this task"
            title="Attach files to this task"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-border-default bg-transparent text-fg-muted transition-colors hover:text-fg-primary disabled:opacity-50"
          >
            <Paperclip
              size={16}
              className={chatUploading ? 'animate-pulse' : ''}
              aria-hidden="true"
            />
          </button>
          <ComposerOptionsButton
            open={showOptions}
            panelId={optionsPanelId}
            count={composerOptionsCount(options)}
            disabled={submitting}
            onToggle={() => setOptionsOpen((open) => !open)}
          />
        </div>
      )}

      <ProjectChatComposer
        value={value}
        onChange={onChange}
        onSend={onSubmit}
        sending={submitting}
        disabled={inputDisabled}
        placeholder={composerPlaceholder}
        transcribeApiUrl={transcribeApiUrl}
        slashCommands={slashCommands}
        agentProfiles={agentProfiles}
        attachments={chatAttachments}
        onFilesSelected={attachments.handleChatFilesSelected}
        onRemoveAttachment={attachments.handleRemoveChatAttachment}
        fileInputRef={chatFileInputRef}
        uploading={chatUploading}
        showShortcutHint={!isMobile}
        // Folded, attach waits in the To row that unfolds on focus, so the idle box is one line.
        showAttachButton={!showToolbar}
        attachTitle="Attach files to this task"
        focusOnMount={focusOnMount}
        inputLabel={inputLabel}
      />
      <ProfilePickerSheet
        open={profileSheet.open}
        anchor={profileSheet.anchor}
        projectId={projectId}
        profiles={agentProfiles}
        selectedProfileId={selectedProfileId}
        pickerState={profilePicker.state}
        usages={profileUsages}
        hiddenUpdating={profilePicker.updating}
        hiddenUpdateError={profilePicker.updateError}
        onSelect={profileChoice.setSelectedProfileId}
        onSetHidden={profilePicker.setHidden}
        onClose={profileChoice.closeProfileSheet}
        onNewProfile={profileChoice.openProfileWizard}
        onEditProfile={selectedProfile ? () => setEditProfileOpen(true) : undefined}
      />
      {selectedProfile && (
        <ProfileFormDialog
          isOpen={editProfileOpen}
          onClose={() => setEditProfileOpen(false)}
          profile={selectedProfile}
          onSave={async (data) => {
            await profileChoice.handleUpdateProfile(
              selectedProfile.id,
              data as UpdateAgentProfileRequest
            );
          }}
          projectId={projectId}
        />
      )}
    </div>
  );
}
