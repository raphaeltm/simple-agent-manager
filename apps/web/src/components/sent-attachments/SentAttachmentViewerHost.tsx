/**
 * Where a sent file's viewer lives when the message that opened it may go away.
 *
 * The chat draws only the rows near the screen. A viewer kept by a message's own row would
 * close by itself when that row leaves: a new message arrives, the list follows it, and the
 * row is gone. So the chat mounts this once above its list and the row only asks it to open.
 * Without a host (the inbox, whose replies are all drawn) `SentAttachments` keeps its own viewer.
 */
import { createContext, type ReactNode, useCallback, useContext, useState } from 'react';

import type { SentFile } from './sent-file';
import { SentAttachmentDialog } from './SentAttachmentDialog';

type OpenSentFile = (files: SentFile[], index: number) => void;

const SentAttachmentViewerContext = createContext<OpenSentFile | null>(null);

/** Opens a sent file in the host's viewer, or null when no host is mounted above. */
export function useSentAttachmentViewerHost(): OpenSentFile | null {
  return useContext(SentAttachmentViewerContext);
}

export function SentAttachmentViewerHost({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<{ files: SentFile[]; index: number } | null>(null);
  const show = useCallback<OpenSentFile>((files, index) => setOpen({ files, index }), []);
  const navigate = useCallback(
    (index: number) => setOpen((current) => (current ? { ...current, index } : current)),
    []
  );
  const close = useCallback(() => setOpen(null), []);
  return (
    <SentAttachmentViewerContext.Provider value={show}>
      {children}
      {open && (
        <SentAttachmentDialog
          files={open.files}
          index={open.index}
          onNavigate={navigate}
          onClose={close}
        />
      )}
    </SentAttachmentViewerContext.Provider>
  );
}
