import type { AgentProfile } from '@simple-agent-manager/shared';
import { vi } from 'vitest';

import { useComposerOverrides } from '../../../src/pages/project-chat/useComposerOverrides';

/** A ready profile choice, with the same per-chat overrides as the real composer. */
export function useTestComposer(profile: AgentProfile) {
  return {
    transcribeApiUrl: '/t',
    projectId: 'p1',
    configuredAgents: [{ id: 'claude-code', name: 'Claude Code' } as never],
    skills: [],
    selectedSkillId: null,
    setSelectedSkillId: vi.fn(),
    profileChoice: {
      agentProfiles: [profile],
      profilesLoading: false,
      selectedProfileId: profile.id,
      setSelectedProfileId: vi.fn(),
      profilePicker: {
        picker: { status: 'ready', state: undefined } as never,
        state: undefined,
        setHidden: vi.fn(),
        updating: false,
        updateError: null,
        refresh: vi.fn(),
      },
      profileSheet: { open: false, anchor: null },
      openProfileSheet: vi.fn(),
      closeProfileSheet: vi.fn(),
      handleUpdateProfile: vi.fn(),
      profileWizard: { open: false } as never,
      openProfileWizard: vi.fn(),
      closeProfileWizard: vi.fn(),
      updateProfileWizard: vi.fn(),
      createProfileFromWizard: vi.fn(),
      createDefaultChatProfile: vi.fn(),
      suggestProfileName: () => 'x',
    },
    attachments: {
      chatAttachments: [],
      chatFileInputRef: { current: null },
      chatUploading: false,
      handleChatFilesSelected: vi.fn(),
      handleRemoveChatAttachment: vi.fn(),
      clearAttachments: vi.fn(),
    },
    overrides: useComposerOverrides('p1'),
  };
}
