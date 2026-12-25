/**
 * Turns at reading Library files for cards.
 *
 * While the API sends a Library file it holds the whole file in memory, out of one budget shared
 * by every upload, download and preview on the installation. A request over that budget is
 * refused at once, not queued. A screen of pictures must not take the budget from someone's
 * upload, so cards read a few files at a time and the rest wait their turn.
 *
 * Throughput: `FILE_STILL_MAX_CONCURRENT_READS` reads start at once, and a turn ends with the
 * read's own result or, at the latest, after `FILE_STILL_READ_TIMEOUT_MS`. Thirty pictures on a
 * connection so slow that every one outlasts its turn all start within 30 / 3 × 20 s = 200 s;
 * pictures that load take about a second each. Only cards near the screen ask, and a card that
 * leaves gives its place up.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { positiveIntEnv } from '../../lib/positive-int-env';

export const DEFAULT_FILE_STILL_MAX_BYTES = 3 * 1024 * 1024;
export const DEFAULT_FILE_STILL_MAX_CONCURRENT_READS = 3;
export const DEFAULT_FILE_STILL_READ_TIMEOUT_MS = 20_000;
export const DEFAULT_FILE_STILL_RETRY_DELAY_MS = 2_000;

/**
 * The largest Library picture or PDF a card reads without being asked. Such a file is downloaded
 * whole to be drawn, so the ceiling is well under the preview's: a card is a decoration, and the
 * preview is one tap away. (A video is asked for its head only and keeps the preview's ceiling.)
 */
export const FILE_STILL_MAX_BYTES = positiveIntEnv(
  import.meta.env.VITE_FILE_STILL_MAX_BYTES,
  DEFAULT_FILE_STILL_MAX_BYTES
);
/** Library files read at once for cards. Three videos at the 10 MB ceiling are 31 of the API's 50 MiB. */
const FILE_STILL_MAX_CONCURRENT_READS = positiveIntEnv(
  import.meta.env.VITE_FILE_STILL_MAX_CONCURRENT_READS,
  DEFAULT_FILE_STILL_MAX_CONCURRENT_READS
);
/** How long one read holds its turn, and how long a cover waits for its file. */
export const FILE_STILL_READ_TIMEOUT_MS = positiveIntEnv(
  import.meta.env.VITE_FILE_STILL_READ_TIMEOUT_MS,
  DEFAULT_FILE_STILL_READ_TIMEOUT_MS
);
/** A read that failed is tried once more after this long: a refusal for memory passes quickly. */
export const FILE_STILL_RETRY_DELAY_MS = positiveIntEnv(
  import.meta.env.VITE_FILE_STILL_RETRY_DELAY_MS,
  DEFAULT_FILE_STILL_RETRY_DELAY_MS
);

let reading = 0;
const waiting: Array<() => void> = [];

/**
 * Asks for a turn. `onTurn` runs when the read may start: now if a place is free, otherwise
 * when one is given back. The returned function gives the turn back, or leaves the line if the
 * turn never came; calling it again does nothing.
 */
export function takeStillTurn(onTurn: () => void): () => void {
  let state: 'waiting' | 'reading' | 'over' = 'waiting';
  const start = () => {
    state = 'reading';
    reading += 1;
    onTurn();
  };
  if (reading < FILE_STILL_MAX_CONCURRENT_READS) start();
  else waiting.push(start);
  return () => {
    if (state === 'over') return;
    if (state === 'waiting') {
      state = 'over';
      const at = waiting.indexOf(start);
      if (at >= 0) waiting.splice(at, 1);
      return;
    }
    state = 'over';
    reading -= 1;
    waiting.shift()?.();
  };
}

/** Runs one read in its turn. The turn ends when the read settles, either way. */
export function withStillTurn<T>(read: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const turn = { giveBack: () => {} };
    turn.giveBack = takeStillTurn(() => {
      // The read settles after this callback returns, so `giveBack` is the real one by then.
      read()
        .then(resolve, reject)
        .finally(() => turn.giveBack());
    });
  });
}

/** Waits `ms`. The one pause between a failed read and its second try. */
export function stillRetryPause(ms: number = FILE_STILL_RETRY_DELAY_MS): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface StillRead {
  /** The element may ask for the file now. */
  show: boolean;
  /** Which try this is (0, then 1): a key, so the second try is a new element. */
  attempt: number;
  /** The element has what it needs: the turn is given back. */
  settled: () => void;
  /** The read did not work. The first time it is tried again after a pause; the second is final. */
  failed: () => void;
}

/**
 * One element's read of a file through `<img>` or `<video>`. `wanted` is the card being near the
 * screen; `queued` is false for a local file, which costs the API nothing and never waits.
 *
 * A read that reports nothing within the timeout gives its turn back and carries on: a slow
 * connection still gets its picture, and a video that stalls does not hold a turn for ever.
 * `onFailed` is told when the second try has failed too.
 */
export function useStillRead(wanted: boolean, queued: boolean, onFailed?: () => void): StillRead {
  const [attempt, setAttempt] = useState(0);
  const [turnFor, setTurnFor] = useState<number | null>(null);
  const attemptRef = useRef(0);
  const giveBackRef = useRef<() => void>(() => {});
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onFailedRef = useRef(onFailed);
  useEffect(() => {
    onFailedRef.current = onFailed;
  });

  const settled = useCallback(() => giveBackRef.current(), []);

  const failed = useCallback(() => {
    giveBackRef.current();
    if (!queued || attemptRef.current > 0) {
      onFailedRef.current?.();
      return;
    }
    if (retryTimerRef.current !== null) return;
    // The failed element goes away while the pause runs: no broken picture is left showing.
    setTurnFor(null);
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      attemptRef.current = 1;
      setAttempt(1);
    }, FILE_STILL_RETRY_DELAY_MS);
  }, [queued]);

  useEffect(
    () => () => {
      if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
    },
    []
  );

  useEffect(() => {
    if (!wanted || !queued) return;
    let stall: ReturnType<typeof setTimeout> | undefined;
    const giveBack = takeStillTurn(() => {
      setTurnFor(attempt);
      // Called later, never during `takeStillTurn`, so `giveBack` exists by then.
      stall = setTimeout(() => giveBack(), FILE_STILL_READ_TIMEOUT_MS);
    });
    const end = () => {
      clearTimeout(stall);
      giveBack();
    };
    giveBackRef.current = end;
    return end;
  }, [wanted, queued, attempt]);

  return { show: queued ? turnFor === attempt : wanted, attempt, settled, failed };
}

/** For tests: nobody is reading and nobody is waiting. */
export function resetStillTurnsForTests(): void {
  reading = 0;
  waiting.length = 0;
}
