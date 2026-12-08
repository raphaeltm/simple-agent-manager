import { act, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, useEffect, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider, useToast } from '../../../src/hooks/useToast';

function TestConsumer() {
  const toast = useToast();
  return (
    <div>
      <button onClick={() => toast.success('Saved!')}>Show Success</button>
      <button onClick={() => toast.error('Failed!')}>Show Error</button>
      <button onClick={() => toast.info('Note')}>Show Info</button>
      <button onClick={() => toast.warning('Watch out')}>Show Warning</button>
    </div>
  );
}

describe('useToast', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders success toast when triggered', () => {
    render(
      <ToastProvider>
        <TestConsumer />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Success'));
    expect(screen.getByText('Saved!')).toBeInTheDocument();
    expect(screen.getByTestId('toast-success')).toBeInTheDocument();
  });

  it('renders error toast when triggered', () => {
    render(
      <ToastProvider>
        <TestConsumer />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Error'));
    expect(screen.getByText('Failed!')).toBeInTheDocument();
    expect(screen.getByTestId('toast-error')).toBeInTheDocument();
  });

  it('dismisses toast when close button clicked', () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <TestConsumer />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Info'));
    expect(screen.getByText('Note')).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByText('Note')).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('auto-dismisses after duration', () => {
    vi.useFakeTimers();

    render(
      <ToastProvider>
        <TestConsumer />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Success'));
    expect(screen.getByText('Saved!')).toBeInTheDocument();

    // Default duration for success is 4000ms
    act(() => {
      vi.advanceTimersByTime(4500);
    });

    expect(screen.queryByText('Saved!')).not.toBeInTheDocument();
  });

  it('keeps error toasts visible for the full six seconds', () => {
    vi.useFakeTimers();
    const { unmount } = render(
      <ToastProvider>
        <TestConsumer />
      </ToastProvider>
    );
    fireEvent.click(screen.getByText('Show Error'));
    act(() => vi.advanceTimersByTime(5999));
    expect(screen.getByText('Failed!')).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText('Failed!')).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
    unmount();
  });

  it.each([500, 0])('preserves an explicit duration of %i milliseconds', (duration) => {
    vi.useFakeTimers();
    function CustomDurationConsumer() {
      const toast = useToast();
      return (
        <button onClick={() => toast.addToast({ message: 'Custom', duration })}>
          Show Custom
        </button>
      );
    }
    const { unmount } = render(
      <ToastProvider>
        <CustomDurationConsumer />
      </ToastProvider>
    );
    fireEvent.click(screen.getByText('Show Custom'));
    expect(screen.getByText('Custom')).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(duration === 0 ? 0 : 1);
    act(() => vi.advanceTimersByTime(duration === 0 ? 6000 : duration - 1));
    expect(screen.getByText('Custom')).toBeInTheDocument();
    if (duration > 0) {
      act(() => vi.advanceTimersByTime(1));
      expect(screen.queryByText('Custom')).not.toBeInTheDocument();
    } else {
      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
      expect(screen.queryByText('Custom')).not.toBeInTheDocument();
    }
    expect(vi.getTimerCount()).toBe(0);
    unmount();
  });

  it('can show multiple toasts simultaneously', () => {
    render(
      <ToastProvider>
        <TestConsumer />
      </ToastProvider>
    );

    fireEvent.click(screen.getByText('Show Success'));
    fireEvent.click(screen.getByText('Show Error'));
    fireEvent.click(screen.getByText('Show Warning'));

    expect(screen.getByText('Saved!')).toBeInTheDocument();
    expect(screen.getByText('Failed!')).toBeInTheDocument();
    expect(screen.getByText('Watch out')).toBeInTheDocument();
  });

  it('cancels every auto-dismiss callback when the provider unmounts', () => {
    vi.useFakeTimers();
    const { unmount } = render(
      <ToastProvider>
        <TestConsumer />
      </ToastProvider>
    );
    fireEvent.click(screen.getByText('Show Success'));
    fireEvent.click(screen.getByText('Show Error'));
    expect(screen.getByText('Saved!')).toBeInTheDocument();
    expect(screen.getByText('Failed!')).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(2);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(6000));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still auto-dismisses after StrictMode replays the provider lifecycle', () => {
    vi.useFakeTimers();
    const { unmount } = render(
      <StrictMode>
        <ToastProvider>
          <TestConsumer />
        </ToastProvider>
      </StrictMode>
    );
    fireEvent.click(screen.getByText('Show Success'));
    expect(screen.getByText('Saved!')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(4000));
    expect(screen.queryByText('Saved!')).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
    fireEvent.click(screen.getByText('Show Error'));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('auto-dismisses toasts created by a child mount effect under StrictMode', () => {
    vi.useFakeTimers();
    function MountToast() {
      const toast = useToast();
      useEffect(() => {
        toast.success('Mounted');
      }, [toast]);
      return null;
    }
    const { unmount } = render(
      <StrictMode>
        <ToastProvider>
          <MountToast />
        </ToastProvider>
      </StrictMode>
    );
    expect(screen.getAllByText('Mounted').length).toBeGreaterThan(0);
    act(() => vi.advanceTimersByTime(4000));
    expect(screen.queryByText('Mounted')).not.toBeInTheDocument();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('throws when used outside provider', () => {
    // Suppress console.error from React error boundary
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    function BadConsumer() {
      useToast();
      return null;
    }

    expect(() => render(<BadConsumer />)).toThrow('useToast must be used within a ToastProvider');

    spy.mockRestore();
  });

  it('context value identity is stable across toast additions (no spurious effect refires)', () => {
    // Regression: before useMemo, adding a toast re-rendered ToastProvider
    // which created a fresh context value object, invalidating every
    // useCallback/useEffect that depended on the toast context.
    const effectFireCount = vi.fn();

    function StabilityProbe() {
      const toast = useToast();
      const toastRef = useRef(toast);

      useEffect(() => {
        effectFireCount();
        toastRef.current = toast;
      }, [toast]);

      return <button onClick={() => toast.success('ping')}>Trigger</button>;
    }

    render(
      <ToastProvider>
        <StabilityProbe />
      </ToastProvider>
    );

    // Initial mount fires the effect once
    expect(effectFireCount).toHaveBeenCalledTimes(1);

    // Show a toast — this causes ToastProvider to re-render (toast list
    // state changes), but the context value object should remain the same
    // reference because all five callbacks are useCallback-stable and the
    // value is useMemo'd.
    fireEvent.click(screen.getByText('Trigger'));

    // The effect must NOT have refired — the toast context identity is stable.
    expect(effectFireCount).toHaveBeenCalledTimes(1);
  });
});
