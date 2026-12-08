import type { GuardCodesSnapshot, SteamTimeSyncInfo } from '@shared/types';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface GuardClockState {
  codes: Record<string, string>;
  remainingSeconds: number;
  timeOffsetSec: number;
  timeSyncedAt: number | null;
  syncingTime: boolean;
  getCurrentCode: (entryId: string) => string | null;
  refreshCodes: () => Promise<void>;
  syncTime: () => Promise<{ ok: boolean; offsetSec: number; error?: string }>;
}

const EMPTY_CODES: Record<string, string> = {};
const RETRY_DELAY_MS = 2_000;

const computeSlot = (offsetSec: number) => {
  const unixSec = Math.floor(Date.now() / 1000) + offsetSec;
  return {
    epochSlot: Math.floor(unixSec / 30),
    remainingSeconds: 30 - (((unixSec % 30) + 30) % 30),
  };
};

export const useGuardClock = (activeCount: number): GuardClockState => {
  const [snapshot, setSnapshot] = useState<GuardCodesSnapshot | null>(null);
  const [timeOffsetSec, setTimeOffsetSec] = useState(0);
  const [timeSyncedAt, setTimeSyncedAt] = useState<number | null>(null);
  const [tick, setTick] = useState(() => computeSlot(0));
  const [syncingTime, setSyncingTime] = useState(false);

  const offsetRef = useRef(0);
  const snapshotRef = useRef<GuardCodesSnapshot | null>(null);
  const codesSlotRef = useRef<number | null>(null);
  const lastAttempt = useRef<{ slot: number; retryAt: number } | null>(null);
  const requestSeq = useRef(0);
  const pendingRequest = useRef<number | null>(null);

  const updateClock = useCallback((offsetSec: number, syncedAt: number | null) => {
    offsetRef.current = offsetSec;
    setTimeOffsetSec(offsetSec);
    setTimeSyncedAt(syncedAt);
    setTick(computeSlot(offsetSec));
  }, []);

  const refreshCodes = useCallback(async () => {
    if (activeCount === 0) return;
    const seq = ++requestSeq.current;
    const slot = computeSlot(offsetRef.current).epochSlot;
    pendingRequest.current = seq;
    lastAttempt.current = { slot, retryAt: Date.now() + RETRY_DELAY_MS };
    try {
      const snap = await window.steamDock.guard.codesSnapshot();
      if (requestSeq.current !== seq) return;
      snapshotRef.current = snap;
      codesSlotRef.current = snap.epochSlot;
      setSnapshot(snap);
      updateClock(snap.timeOffsetSec, snap.timeSyncedAt);
    } catch {
      if (requestSeq.current === seq) {
        lastAttempt.current = { slot, retryAt: Date.now() + RETRY_DELAY_MS };
      }
    } finally {
      if (pendingRequest.current === seq) pendingRequest.current = null;
    }
  }, [activeCount, updateClock]);

  const applyTimeSync = useCallback((info: SteamTimeSyncInfo) => {
    if (!info.ok) return;
    updateClock(info.offsetSec, info.syncedAt);
    return refreshCodes();
  }, [refreshCodes, updateClock]);

  useEffect(() => {
    const offTimeSynced = window.steamDock.guard.onTimeSynced((info) => { void applyTimeSync(info); });
    if (activeCount === 0) {
      snapshotRef.current = null;
      codesSlotRef.current = null;
      lastAttempt.current = null;
      setSnapshot(null);
      return offTimeSynced;
    }

    void refreshCodes();

    let timer: ReturnType<typeof setTimeout>;
    const updateTick = () => {
      const current = computeSlot(offsetRef.current);
      setTick((prev) => prev.epochSlot === current.epochSlot &&
        prev.remainingSeconds === current.remainingSeconds ? prev : current);
      const attempt = lastAttempt.current;
      if (current.epochSlot !== codesSlotRef.current && pendingRequest.current === null &&
        (!attempt || current.epochSlot !== attempt.slot || Date.now() >= attempt.retryAt)) {
        void refreshCodes();
      }
      timer = setTimeout(updateTick, 1000 - (Date.now() % 1000));
    };
    updateTick();

    const onFocus = () => void refreshCodes();
    window.addEventListener('focus', onFocus);
    return () => {
      requestSeq.current++;
      pendingRequest.current = null;
      clearTimeout(timer);
      offTimeSynced();
      window.removeEventListener('focus', onFocus);
    };
  }, [activeCount, applyTimeSync, refreshCodes]);

  const syncTime = useCallback(async () => {
    setSyncingTime(true);
    try {
      const res = await window.steamDock.guard.syncTime();
      await applyTimeSync(res);
      return { ok: res.ok, offsetSec: res.offsetSec, error: res.error };
    } finally {
      setSyncingTime(false);
    }
  }, [applyTimeSync]);

  const getCurrentCode = useCallback((entryId: string) => {
    if (activeCount === 0 || computeSlot(offsetRef.current).epochSlot !== codesSlotRef.current) return null;
    return snapshotRef.current?.codes[entryId] ?? null;
  }, [activeCount]);

  const currentSlot = computeSlot(timeOffsetSec).epochSlot;
  return {
    codes: activeCount > 0 && snapshot?.epochSlot === currentSlot ? snapshot.codes : EMPTY_CODES,
    remainingSeconds: tick.remainingSeconds,
    timeOffsetSec,
    timeSyncedAt,
    syncingTime,
    getCurrentCode,
    refreshCodes,
    syncTime,
  };
};
