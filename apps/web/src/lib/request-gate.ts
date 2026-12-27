import { holdDiagrams } from '@simple-agent-manager/acp-client/diagram-gate';
import { useSyncExternalStore } from 'react';

/**
 * The one barrier between a page showing a saved chat and the network.
 *
 * While the installed app shows a saved chat before the session check has answered
 * (`lib/saved-identity.ts`), nobody has confirmed who is signed in. Until then nothing may leave
 * the page: a read could return another account's data into this account's screen, and a write
 * would be made as whoever the cookie belongs to.
 *
 * It sits on the browser's own transports instead of on SAM's API client because the app also
 * calls `fetch`, `WebSocket`, `XMLHttpRequest` and `sendBeacon` directly from many places, and the
 * next one added would not know about the barrier. It is installed only for a page load that shows
 * a saved chat, so every other page load runs on untouched browser functions.
 *
 * - a read (`GET`, `HEAD`) waits, and is sent when the identity is confirmed;
 * - anything else is refused at once, never queued: a write must not fire later on its own;
 * - a picture, video or frame gets its address when the identity is confirmed ({@link holdElements});
 * - a diagram is drawn when the identity is confirmed, because drawing one can load an address its
 *   source names;
 * - only the session check itself, and signing out, go through.
 */

/** Thrown by a request that was refused because the identity is not confirmed. Nothing was sent. */
export class RequestHeldError extends Error {
  constructor() {
    super('Not sent: SAM is still verifying your session.');
    this.name = 'RequestHeldError';
  }
}

/** Requests that may be sent before the identity is known: they establish it, or end it. */
const ALLOWED_PATHS: ReadonlySet<string> = new Set(['/api/auth/get-session', '/api/auth/sign-out']);

interface HeldGate {
  opened: Promise<void>;
  open: () => void;
  restore: () => void;
}

let gate: HeldGate | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function isAllowed(input: RequestInfo | URL): boolean {
  const url = input instanceof Request ? input.url : String(input);
  try {
    return ALLOWED_PATHS.has(new URL(url, window.location.href).pathname);
  } catch {
    return false;
  }
}

/** The app's own files (its logo), and data already on the page: loading them tells nobody anything. */
function isAppFile(address: string): boolean {
  try {
    const url = new URL(address, window.location.href);
    if (url.protocol === 'data:' || url.protocol === 'blob:') return true;
    return url.origin === window.location.origin && !url.pathname.startsWith('/api/');
  } catch {
    return false;
  }
}

/**
 * An element loads its address by itself, past `fetch`: a picture in a message, an author's
 * avatar. While the barrier is closed the address is kept aside, and an `<img>` shows its `alt`.
 * React sets it as an attribute, and once more as a property for `<img>`.
 */
function holdElements(): { restore: () => void; load: () => void } {
  const LOADING = ['src', 'srcset', 'poster'];
  const waiting = new Map<Element, Map<string, string>>();
  const undo: Array<() => void> = [];
  const { setAttribute, removeAttribute } = Element.prototype;

  for (const { prototype } of [
    HTMLImageElement,
    HTMLMediaElement,
    HTMLSourceElement,
    HTMLIFrameElement,
  ]) {
    const override = (name: string, descriptor: PropertyDescriptor) => {
      const own = Object.getOwnPropertyDescriptor(prototype, name);
      Object.defineProperty(prototype, name, { configurable: true, ...descriptor });
      undo.push(() => {
        if (own) Object.defineProperty(prototype, name, own);
        else Reflect.deleteProperty(prototype, name);
      });
    };
    override('setAttribute', {
      value(this: Element, name: string, value: string) {
        if (!LOADING.includes(name.toLowerCase()) || isAppFile(value)) {
          waiting.get(this)?.delete(name.toLowerCase());
          setAttribute.call(this, name, value);
          return;
        }
        const addresses = waiting.get(this) ?? new Map<string, string>();
        waiting.set(this, addresses.set(name.toLowerCase(), value));
      },
    });
    override('removeAttribute', {
      value(this: Element, name: string) {
        waiting.get(this)?.delete(name.toLowerCase());
        removeAttribute.call(this, name);
      },
    });
    const src = Object.getOwnPropertyDescriptor(prototype, 'src');
    override('src', {
      get: src?.get,
      set(this: Element, value: string) {
        this.setAttribute('src', value);
      },
    });
  }

  return {
    restore: () => {
      for (const step of undo) step();
    },
    load: () => {
      for (const [element, addresses] of waiting) {
        // Scrolled away meanwhile. (A detached media element may still be in use.)
        if (element instanceof HTMLImageElement && !element.isConnected) continue;
        for (const [name, value] of addresses) element.setAttribute(name, value);
      }
    },
  };
}

function waitUntilOpened(opened: Promise<void>, signal: AbortSignal | null | undefined) {
  if (!signal) return opened;
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason as Error);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    void opened.then(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    });
  });
}

/** Close the barrier. Idempotent. */
export function holdRequests(): void {
  if (gate) return;
  const realFetch = window.fetch;
  const RealWebSocket = window.WebSocket;
  const realSend = XMLHttpRequest.prototype.send;
  const beaconOwner = Object.getOwnPropertyDescriptor(navigator, 'sendBeacon');

  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });

  window.fetch = async (input, init) => {
    if (isAllowed(input)) return realFetch.call(window, input, init);
    const request = input instanceof Request ? input : null;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') throw new RequestHeldError();
    await waitUntilOpened(opened, init?.signal ?? request?.signal);
    return realFetch.call(window, input, init);
  };
  window.WebSocket = new Proxy(RealWebSocket, {
    construct() {
      throw new RequestHeldError();
    },
  });
  XMLHttpRequest.prototype.send = () => {
    throw new RequestHeldError();
  };
  Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: () => false });

  const elements = holdElements();
  holdDiagrams(opened);

  gate = {
    opened,
    open: () => {
      open();
      elements.load();
    },
    restore: () => {
      elements.restore();
      window.fetch = realFetch;
      window.WebSocket = RealWebSocket;
      XMLHttpRequest.prototype.send = realSend;
      if (beaconOwner) Object.defineProperty(navigator, 'sendBeacon', beaconOwner);
      else delete (navigator as { sendBeacon?: unknown }).sendBeacon;
    },
  };
  notify();
}

/** The identity is confirmed: restore the browser's transports and send the waiting reads. */
export function releaseRequests(): void {
  const held = gate;
  if (!held) return;
  gate = null;
  held.restore();
  held.open();
  notify();
}

/** Whether the barrier is closed. For code outside React; components use {@link useRequestsHeld}. */
export function requestsHeld(): boolean {
  return gate !== null;
}

/** Resolves once the identity is confirmed; at once when nothing is held. */
export function untilRequestsReleased(): Promise<void> {
  return gate?.opened ?? Promise.resolve();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether the barrier is closed: hold sockets and actions that fire on their own. */
export function useRequestsHeld(): boolean {
  return useSyncExternalStore(subscribe, requestsHeld, () => false);
}
