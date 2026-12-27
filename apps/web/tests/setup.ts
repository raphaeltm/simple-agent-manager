import '@testing-library/jest-dom/vitest';
// jsdom does not implement IndexedDB. The query-cache persister
// (src/lib/query-persistence.ts) is IDB-backed, and AuthProvider drives it on
// every identity transition, so any test that mounts AuthProvider touches it.
import 'fake-indexeddb/auto';

import { afterEach, vi } from 'vitest';

import { forgetOptimisticMessages } from '../src/lib/merge-messages';

// Optimistic-row bookkeeping is module state; tests reuse ids like `optimistic-abc`.
afterEach(() => forgetOptimisticMessages());

// jsdom does not implement window.matchMedia — stub it globally for useIsMobile hook
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

// jsdom does not implement ResizeObserver — stub it globally for width-measuring components
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
