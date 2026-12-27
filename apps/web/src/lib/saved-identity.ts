import { useSyncExternalStore } from 'react';

import { registerAuthCleanup } from './auth-cleanup';
import { isInstalledApp } from './display-mode';
import { buildLibraryCacheNamespace, clearLibraryCache } from './library-cache';
import { QUERY_PERSIST_MAX_AGE_MS, readPositiveIntEnv } from './query-persist-config';
import { holdRequests, releaseRequests } from './request-gate';
import { type JsonRecord, maybeJsonRecord } from './runtime-validation';

/**
 * Showing a saved chat before the server has said who is signed in.
 *
 * Reopening the installed app on a chat already saved on the device used to wait for the session
 * check, because the saved copy is filed under the user's id and only the server's answer named
 * that user. This module keeps the id of the last person the server confirmed on this device, so
 * the right copy can be opened first.
 *
 * It is a pointer into this device's own storage, never a sign-in:
 *
 * 1. the hint holds an id and a display name: no email, role, approval status or token;
 * 2. nothing is written to the saved cache until the server confirms the same user
 *    (`useQueryCachePersistence`, `writable`);
 * 3. nothing is requested or sent until then (`lib/request-gate.ts`);
 * 4. every control on the page is disabled until then (`components/SavedChatFrame.tsx`);
 * 5. if the server names nobody, or anyone else, the saved copy is deleted and the page is loaded
 *    again from scratch ({@link rejectSavedIdentity}), so no code that ran for the old identity
 *    is left running when the barrier opens.
 *
 * It applies to a page load that opens on a project chat, in the installed app only.
 */

const HINT_KEY = 'sam-identity-hint:v1';

/** Longest the page waits for the saved copy to be deleted before it reloads anyway. */
const DISCARD_TIMEOUT_MS = 1_000;

/** How often a page still waiting for the server checks that the hint may still be used. */
const EXPIRY_CHECK_MS = 60_000;

export interface SavedIdentity {
  id: string;
  name: string | null;
}

interface IdentityHint extends SavedIdentity {
  resolvedAt: number;
}

type Mode = 'standalone' | 'always' | 'never';

function configuredMode(): Mode {
  const raw = import.meta.env?.VITE_CHAT_PAINT_BEFORE_AUTH;
  return raw === 'always' || raw === 'never' ? raw : 'standalone';
}

/** Oldest hint that is still used. A hint older than the saved cache would open nothing. */
const HINT_MAX_AGE_MS = readPositiveIntEnv(
  import.meta.env?.VITE_IDENTITY_HINT_MAX_AGE_MS,
  QUERY_PERSIST_MAX_AGE_MS
);

/** Whether this page may keep what it needs to show a chat before the session check. */
export function savedChatFirstAllowed(): boolean {
  const mode = configuredMode();
  return mode === 'always' || (mode === 'standalone' && isInstalledApp());
}

/** The chat a path opens, or null for every other page. */
export function chatOfPath(pathname: string): { projectId: string; sessionId: string } | null {
  const match = /^\/projects\/([^/]+)\/chat\/([^/]+)\/?$/.exec(pathname);
  if (!match?.[1] || !match[2]) return null;
  try {
    return { projectId: decodeURIComponent(match[1]), sessionId: decodeURIComponent(match[2]) };
  } catch {
    return null;
  }
}

function storedHint(): JsonRecord | null {
  try {
    return maybeJsonRecord(JSON.parse(localStorage.getItem(HINT_KEY) ?? 'null'));
  } catch {
    return null;
  }
}

/** The stored hint, if it is complete and recent enough to use. */
function usableHint(): SavedIdentity | null {
  const hint = storedHint();
  if (!hint || typeof hint.id !== 'string' || !hint.id) return null;
  if (typeof hint.resolvedAt !== 'number') return null;
  const age = Date.now() - hint.resolvedAt;
  // A date in the future means the clock moved: its real age is unknown.
  if (age < 0 || age > HINT_MAX_AGE_MS) return null;
  return { id: hint.id, name: typeof hint.name === 'string' ? hint.name : null };
}

async function deleteSavedCopy(userId: string): Promise<boolean> {
  const namespace = buildLibraryCacheNamespace(userId);
  if (!namespace) return true;
  clearLibraryCache(namespace);
  return import('./query-persistence')
    .then((persistence) => persistence.removePersistedQueryCache(namespace))
    .catch(() => false);
}

function storeHint(hint: IdentityHint): void {
  try {
    localStorage.setItem(HINT_KEY, JSON.stringify(hint));
  } catch {
    // Storage full or blocked. What was there may be used no longer, and the next open waits for
    // the session check, as it always did.
    forgetIdentity();
  }
}

/** Forget who was signed in here. The next open waits for the session check. */
export function forgetIdentity(): void {
  try {
    localStorage.removeItem(HINT_KEY);
  } catch {
    // Nothing was stored, or nothing can be: either way there is no hint to use.
  }
}

/** Who to remember once a deletion is done. The latest answer decides, also if it came meanwhile. */
let successor: IdentityHint | null = null;

/**
 * Delete a user's saved copy, and only then remember the user who took their place. Until it is
 * deleted the hint keeps the old id, too old to be used, so a deletion that failed or was
 * interrupted is repeated when the server next answers ({@link rememberIdentity}).
 */
async function discardIdentity(id: string, next: IdentityHint | null = null): Promise<void> {
  successor = next;
  storeHint({ id, name: null, resolvedAt: 0 });
  const deleted = await deleteSavedCopy(id);
  // Changed meanwhile: signed out, or the same user came back.
  if (!deleted || storedHint()?.resolvedAt !== 0) return;
  if (successor) storeHint(successor);
  else forgetIdentity();
}

/**
 * Record what the server just answered: the user it confirmed, or nobody.
 *
 * If this device remembered somebody else, their saved copy is deleted too. That also covers a
 * session that ended while the app was closed, whose copy used to stay until the next sign-out.
 */
export function rememberIdentity(user: SavedIdentity | null): void {
  const hint =
    user && savedChatFirstAllowed()
      ? { id: user.id, name: user.name, resolvedAt: Date.now() }
      : null;
  const previousId = storedHint()?.id;
  if (typeof previousId === 'string' && previousId !== user?.id) {
    void discardIdentity(previousId, hint);
  } else if (hint) {
    storeHint(hint);
  }
}

export interface UnconfirmedIdentity {
  identity: SavedIdentity;
  /** Refused: the saved copy is being deleted and the page is about to load again. */
  rejected: boolean;
}

/** The identity this page load started on, until the server confirms it. */
let current: UnconfirmedIdentity | null = null;
let stopListening: (() => void) | null = null;
let expiryCheck: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function update(next: UnconfirmedIdentity | null): void {
  current = next;
  for (const listener of listeners) listener();
}

function stopListeningForSignOut(): void {
  stopListening?.();
  stopListening = null;
  clearInterval(expiryCheck);
}

/**
 * A page left open without an answer: the age limit holds for it too, not only when it opens. So
 * does an answer another window got: by then the hint may name somebody else.
 */
function leaveWhenExpired(): void {
  if (usableHint()?.id !== current?.identity.id) window.location.reload();
}

/**
 * Start this page load on the saved identity if it opens a chat and may be shown first.
 *
 * Runs before the app renders, so the barrier is closed before anything can send a request.
 */
export function startSavedIdentity(): void {
  if (current || !savedChatFirstAllowed() || !chatOfPath(window.location.pathname)) return;
  const identity = usableHint();
  if (!identity) return;
  holdRequests();
  // Another tab signed out, or switched account, before the server answered this one.
  stopListening = registerAuthCleanup(() => void rejectSavedIdentity());
  expiryCheck = setInterval(leaveWhenExpired, EXPIRY_CHECK_MS);
  update({ identity, rejected: false });
}

/** The server named the same user: let the page work normally. */
export function confirmSavedIdentity(): void {
  if (!current || current.rejected) return;
  stopListeningForSignOut();
  releaseRequests();
  update(null);
}

/**
 * The user asked to sign out before the server confirmed who they are. `signOut` deletes every
 * saved copy and leaves the page itself, so the sign-out it announces must not also reject it.
 */
export function leaveSavedIdentityToSignOut(): void {
  stopListeningForSignOut();
  forgetIdentity();
}

/**
 * The server named nobody, or somebody else: delete the saved copy and load the page again.
 *
 * The barrier is never opened in this page: a retry or a timer started for the old identity would
 * otherwise be sent with the new one's cookie. The new page load has no hint, so it takes the
 * ordinary route: sign-in for nobody, their own page for somebody else.
 */
export async function rejectSavedIdentity(): Promise<void> {
  if (!current || current.rejected) return;
  const { identity } = current;
  stopListeningForSignOut();
  update({ identity, rejected: true });
  await Promise.race([
    discardIdentity(identity.id),
    new Promise((resolve) => setTimeout(resolve, DISCARD_TIMEOUT_MS)),
  ]);
  // A hint that could not be deleted would start this over: leave for a page that has no chat.
  if (usableHint()) window.location.replace('/');
  else window.location.reload();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The identity this page load started on, until the server confirms it; null on every other. */
export function useUnconfirmedIdentity(): UnconfirmedIdentity | null {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => null
  );
}
