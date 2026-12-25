import { act, fireEvent } from '@testing-library/react';
import { vi } from 'vitest';

import { DEFAULT_FILE_STILL_RETRY_DELAY_MS } from '../../src/components/file-card/still-queue';

/**
 * A picture or a video frame that will not load, as the browser reports it: the first try
 * fails, the card waits and tries once more, and that fails too. `find` gives the element of
 * each try (the second try is a new element).
 */
export async function failStillTwice(find: () => Element): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    fireEvent.error(find());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEFAULT_FILE_STILL_RETRY_DELAY_MS);
    });
    fireEvent.error(find());
  } finally {
    vi.useRealTimers();
  }
}
