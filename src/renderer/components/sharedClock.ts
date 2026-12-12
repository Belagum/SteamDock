import { useCallback, useSyncExternalStore } from 'react';

export const createSharedClock = (
  intervalMs: number,
  visibility: (Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & {
    visibilityState: DocumentVisibilityState;
  }) | undefined,
  focus?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
) => {
  const listeners = new Map<() => void, ((now: number) => number | undefined) | undefined>();
  let now = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const schedule = () => {
    stop();
    if (listeners.size === 0 || visibility?.visibilityState === 'hidden') return;
    const current = Date.now();
    let delay = intervalMs - (current % intervalMs);
    for (const nextDeadline of listeners.values()) {
      const deadline = nextDeadline?.(current);
      if (deadline !== undefined) delay = Math.min(delay, deadline - current);
    }
    timer = setTimeout(tick, delay);
  };

  function tick() {
    if (visibility?.visibilityState === 'hidden') {
      stop();
      return;
    }
    now = Date.now();
    schedule();
    for (const listener of listeners.keys()) listener();
  }

  const subscribe = (listener: () => void, nextDeadline?: (now: number) => number | undefined) => {
    listeners.set(listener, nextDeadline);
    if (listeners.size === 1) {
      visibility?.addEventListener('visibilitychange', tick);
      focus?.addEventListener('focus', tick);
      tick();
    } else if (nextDeadline) tick();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        stop();
        visibility?.removeEventListener('visibilitychange', tick);
        focus?.removeEventListener('focus', tick);
      } else if (nextDeadline) schedule();
    };
  };

  return { subscribe, getSnapshot: () => now };
};

const visibility = typeof document === 'undefined' ? undefined : document;
export const secondClock = createSharedClock(1000, visibility, typeof window === 'undefined' ? undefined : window);
export const banClock = createSharedClock(30_000, visibility);

const noopSubscribe = () => () => {};
export const useBanTime = (active: boolean) =>
  useSyncExternalStore(active ? banClock.subscribe : noopSubscribe, banClock.getSnapshot, banClock.getSnapshot);

export const useNextBanExpiry = (expiries: readonly number[]) => {
  const nextExpiry = useCallback((now: number) => expiries.find((expiresAt) => expiresAt > now), [expiries]);
  const subscribe = useCallback((listener: () => void) => banClock.subscribe(listener, nextExpiry), [nextExpiry]);
  const snapshot = () => nextExpiry(banClock.getSnapshot());
  return useSyncExternalStore(snapshot() !== undefined ? subscribe : noopSubscribe, snapshot, snapshot);
};
