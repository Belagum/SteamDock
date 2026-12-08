import { useCallback, useEffect, useRef, useState } from 'react';

export interface GuardClockState {
  codes: Record<string, string>;
  remainingSeconds: number;
  timeOffsetSec: number;
  timeSyncedAt: number | null;
  syncingTime: boolean;
  refreshCodes: () => Promise<void>;
  syncTime: () => Promise<{ ok: boolean; offsetSec: number; error?: string }>;
}

const computeSlot = (offsetSec: number): { epochSlot: number; remainingSeconds: number } => {
  const unixSec = Math.floor(Date.now() / 1000) + offsetSec;
  const epochSlot = Math.floor(unixSec / 30);
  const mod = ((unixSec % 30) + 30) % 30;
  return { epochSlot, remainingSeconds: 30 - mod };
};

/**
 * Shared 30-second Steam Guard ticker.
 * Calls `guard.codesSnapshot()` once per 30s epoch (plus on mount/focus/list change/time sync),
 * updating only the local countdown between rotations so IPC stays flat at any account count.
 */
export const useGuardClock = (activeCount: number): GuardClockState => {
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [timeOffsetSec, setTimeOffsetSec] = useState(0);
  const [timeSyncedAt, setTimeSyncedAt] = useState<number | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState(() => computeSlot(0).remainingSeconds);
  const [syncingTime, setSyncingTime] = useState(false);

  const offsetRef = useRef(0);
  const lastSlotRef = useRef<number | null>(null);

  const refreshCodes = useCallback(async () => {
    if (activeCount === 0) {
      setCodes({});
      return;
    }
    try {
      const snap = await window.steamDock.guard.codesSnapshot();
      offsetRef.current = snap.timeOffsetSec;
      lastSlotRef.current = snap.epochSlot;
      setCodes(snap.codes);
      setTimeOffsetSec(snap.timeOffsetSec);
      setTimeSyncedAt(snap.timeSyncedAt);
      setRemainingSeconds(snap.remainingSeconds);
    } catch {
      // Keep last known snapshot on transient IPC failure
    }
  }, [activeCount]);

  useEffect(() => {
    if (activeCount === 0) {
      setCodes({});
      lastSlotRef.current = null;
      return;
    }

    void refreshCodes();

    const tick = () => {
      const { epochSlot, remainingSeconds: rem } = computeSlot(offsetRef.current);
      setRemainingSeconds(rem);
      if (lastSlotRef.current !== null && epochSlot !== lastSlotRef.current) {
        lastSlotRef.current = epochSlot;
        void refreshCodes();
      }
    };

    const timer = setInterval(tick, 500);
    const onFocus = () => void refreshCodes();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [activeCount, refreshCodes]);

  const syncTime = useCallback(async () => {
    setSyncingTime(true);
    try {
      const res = await window.steamDock.guard.syncTime();
      offsetRef.current = res.offsetSec;
      setTimeOffsetSec(res.offsetSec);
      setTimeSyncedAt(res.syncedAt);
      if (activeCount > 0) {
        await refreshCodes();
      }
      return { ok: res.ok, offsetSec: res.offsetSec, error: res.error };
    } finally {
      setSyncingTime(false);
    }
  }, [activeCount, refreshCodes]);

  return {
    codes,
    remainingSeconds,
    timeOffsetSec,
    timeSyncedAt,
    syncingTime,
    refreshCodes,
    syncTime,
  };
};
