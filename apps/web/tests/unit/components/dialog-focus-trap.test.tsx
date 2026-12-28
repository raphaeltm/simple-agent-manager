import { fireEvent, render, screen } from '@testing-library/react';
import { type ReactNode, useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { useDialogFocusTrap } from '../../../src/components/chat/useDialogFocusTrap';

function Dialog({ player, children }: { player: boolean; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(ref, vi.fn());
  return (
    <>
      <div ref={ref} role="dialog" aria-label="File" tabIndex={-1}>
        <button type="button">Download</button>
        <button type="button">Close</button>
        {player && (
          // eslint-disable-next-line jsx-a11y/media-has-caption -- a stand-in for the viewer's player
          <video controls data-testid="player" />
        )}
        {children}
      </div>
      <button type="button">Behind</button>
    </>
  );
}

/** Whether the trap took the key; otherwise the browser moves focus on as usual. */
const tabTaken = (shiftKey = false) =>
  !fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey });

describe('useDialogFocusTrap', () => {
  it('skips hidden sections and wraps at a disclosure even without any inner links', () => {
    render(
      <Dialog player={false}>
        <details>
          <summary>Destination</summary>
          <p>Unattributed connection</p>
        </details>
        <div hidden>
          <button type="button">Hidden</button>
        </div>
      </Dialog>
    );
    screen.getByRole('button', { name: 'Close' }).focus();
    expect(tabTaken()).toBe(false);
    const first = screen.getByRole('button', { name: 'Download' });
    first.focus();
    expect(tabTaken(true)).toBe(true);
    expect(screen.getByText('Destination')).toHaveFocus();
    expect(tabTaken()).toBe(true);
    expect(first).toHaveFocus();
  });

  it('includes a link in the tab order only while its disclosure is open', () => {
    render(
      <Dialog player={false}>
        <details>
          <summary>Destination</summary>
          <a href="/chat">Linked chat</a>
        </details>
      </Dialog>
    );
    const summary = screen.getByText('Destination');
    expect(tabTaken(true)).toBe(true);
    expect(summary).toHaveFocus();
    fireEvent.click(summary);
    expect(tabTaken()).toBe(false);
    screen.getByRole('button', { name: 'Download' }).focus();
    expect(tabTaken(true)).toBe(true);
    expect(screen.getByRole('link', { name: 'Linked chat' })).toHaveFocus();
  });

  it('wraps from the last control to the first', () => {
    render(<Dialog player={false} />);
    screen.getByRole('button', { name: 'Close' }).focus();
    expect(tabTaken()).toBe(true);
    expect(screen.getByRole('button', { name: 'Download' })).toHaveFocus();
  });

  it('lets Tab go on to a player after the last button, and through its own controls', () => {
    render(<Dialog player />);
    screen.getByRole('button', { name: 'Close' }).focus();
    expect(tabTaken()).toBe(false);
    screen.getByRole('button', { name: 'Download' }).focus();
    expect(tabTaken(true)).toBe(true);
    const player = screen.getByTestId('player');
    player.tabIndex = 0; // jsdom does not focus a player by itself.
    player.focus();
    expect(tabTaken()).toBe(false);
    // The player's own last button: the browser has moved focus out of the dialog.
    screen.getByRole('button', { name: 'Behind' }).focus();
    expect(screen.getByRole('button', { name: 'Download' })).toHaveFocus();
  });

  it('keeps Shift+Tab inside from the dialog itself, where focus starts', () => {
    render(<Dialog player={false} />);
    expect(screen.getByRole('dialog')).toHaveFocus();
    expect(tabTaken(true)).toBe(true);
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
  });
});
