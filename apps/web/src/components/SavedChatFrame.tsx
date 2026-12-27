import { Button } from '@simple-agent-manager/ui';
import { CloudOff } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';

import { readPositiveIntEnv } from '../lib/query-persist-config';
import { NOTICE_ACTION_CLASS, NoticeSlab } from './chat-notices/NoticeSlab';

/** How long the session check may take before the page says it is waiting for it. */
const DEFAULT_SLOW_CHECK_MS = 8_000;
/** How long "Try again" says it is checking: a check without a connection fails too fast to see. */
const CHECKING_LABEL_MS = 1_000;
/** Pause between attempts after a failed session check, while the page is visible. */
const DEFAULT_RETRY_MS = 5_000;

const SLOW_CHECK_MS = readPositiveIntEnv(
  import.meta.env?.VITE_SESSION_CONFIRM_NOTICE_MS,
  DEFAULT_SLOW_CHECK_MS
);
const RETRY_MS = readPositiveIntEnv(
  import.meta.env?.VITE_SESSION_CONFIRM_RETRY_MS,
  DEFAULT_RETRY_MS
);

const NOTICE_TITLE = "Can't reach SAM";
const NOTICE_DETAIL =
  'This is the copy saved on this device. You can read it, but everything else is off until SAM answers.';

interface SavedChatFrameProps {
  children: ReactNode;
  /** The server has not said who is signed in. */
  isUnconfirmed: boolean;
  /** The last session check failed without an answer (offline, a server error). */
  checkFailed: boolean;
  onRetry: (() => void) | undefined;
}

/**
 * A page showing a saved chat. Until the session check answers, the chat can be read and scrolled
 * but every control is disabled: the fieldset does that for the whole page, including controls
 * added later. It takes no part in layout (`contents`), and stays in place once the session is
 * confirmed so the page under it is never mounted again.
 */
export function SavedChatFrame({
  children,
  isUnconfirmed,
  checkFailed,
  onRetry,
}: Readonly<SavedChatFrameProps>) {
  // Latched: a retry in progress clears the failure, and the notice must not blink with it.
  const [noticeShown, setNoticeShown] = useState(false);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    if (!isUnconfirmed) {
      setNoticeShown(false);
      return;
    }
    if (checkFailed) {
      setNoticeShown(true);
      return;
    }
    const timer = setTimeout(() => setNoticeShown(true), SLOW_CHECK_MS);
    return () => clearTimeout(timer);
  }, [checkFailed, isUnconfirmed]);

  useEffect(() => {
    if (!isUnconfirmed || !checkFailed) return;
    const timer = setInterval(() => {
      if (!document.hidden) onRetry?.();
    }, RETRY_MS);
    return () => clearInterval(timer);
  }, [checkFailed, isUnconfirmed, onRetry]);

  useEffect(() => {
    if (!checking) return;
    const timer = setTimeout(() => setChecking(false), CHECKING_LABEL_MS);
    return () => clearTimeout(timer);
  }, [checking]);

  // One region that stays mounted: a region added together with its text is often not read out.
  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    if (!isUnconfirmed) setAnnouncement('');
    else
      setAnnouncement(noticeShown ? `${NOTICE_TITLE}. ${NOTICE_DETAIL}` : 'Verifying your session');
  }, [isUnconfirmed, noticeShown]);

  return (
    <>
      <fieldset disabled={isUnconfirmed} className="contents" data-testid="saved-chat-frame">
        {children}
      </fieldset>
      <span className="sr-only" role="status">
        {announcement}
      </span>
      {isUnconfirmed && noticeShown && (
        <div className="fixed inset-x-3 bottom-[calc(0.75rem+env(safe-area-inset-bottom))] z-50 mx-auto max-w-xl">
          <NoticeSlab
            tone="warning"
            className="sam-glass-live"
            icon={<CloudOff size={16} />}
            title={NOTICE_TITLE}
            detail={NOTICE_DETAIL}
            actions={
              <Button
                size="sm"
                variant="raised"
                className={NOTICE_ACTION_CLASS}
                onClick={() => {
                  setChecking(true);
                  onRetry?.();
                }}
              >
                {checking ? 'Checking...' : 'Try again'}
              </Button>
            }
            data-testid="saved-chat-notice"
          />
        </div>
      )}
    </>
  );
}
