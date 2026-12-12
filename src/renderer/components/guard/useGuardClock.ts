import { getGuardTime, guardSlotEndMs } from '@shared/guard-time';
import type { GuardCodesSnapshot, SteamTimeSyncInfo } from '@shared/types';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

export interface GuardClockState {
  codes: Record<string, string>;
  timeOffsetSec: number;
  timeSyncedAt: number | null;
  syncingTime: boolean;
  getCurrentCode: (entryId: string) => string | null;
  refreshCodes: () => Promise<void>;
  syncTime: () => Promise<{ ok: boolean; offsetSec: number; error?: string }>;
}

const EMPTY_CODES: Record<string, string> = {};
const RETRY_DELAY_MS = 2_000;

export const guardIdsKey = (entries: readonly { id: string }[]): string =>
  JSON.stringify([...new Set(entries.map((entry) => entry.id))].sort());

export const useGuardClock = (entries: readonly { id: string }[]): GuardClockState => {
  const key = useMemo(() => guardIdsKey(entries), [entries]);
  const [snapshot, setSnapshot] = useState<{ key: string; data: GuardCodesSnapshot } | null>(null);
  const [time, setTime] = useState({ offsetSec: 0, syncedAt: null as number | null });
  const [syncingTime, setSyncingTime] = useState(false);
  const offset = useRef(0);
  const live = useRef<typeof snapshot>(null);
  const refresh = useRef<() => Promise<void>>(async () => {});
  const applySync = useRef<(info: SteamTimeSyncInfo) => Promise<void>>(async () => {});

  useLayoutEffect(() => {
    const active = key !== '[]';
    let disposed = false;
    let dirty = true;
    let sequence = 0;
    let pendingSlot: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    live.current = null;
    setSnapshot(null);

    const updateTime = (offsetSec: number, syncedAt: number | null) => {
      offset.current = offsetSec;
      setTime((previous) => previous.offsetSec === offsetSec && previous.syncedAt === syncedAt
        ? previous : { offsetSec, syncedAt });
    };

    const schedule = (retryMs = Infinity) => {
      clearTimeout(timer);
      if (!active || document.visibilityState === 'hidden') return;
      const now = Date.now();
      const { epochSlot } = getGuardTime(now, offset.current);
      const boundary = guardSlotEndMs(epochSlot, offset.current);
      timer = setTimeout(check, Math.min(boundary - now, retryMs));
    };

    const load = async (force = false) => {
      if (force) dirty = true;
      if (!active || document.visibilityState === 'hidden') return;
      const { epochSlot } = getGuardTime(Date.now(), offset.current);
      if (live.current && live.current.data.epochSlot !== epochSlot) {
        live.current = null;
        setSnapshot(null);
      }
      schedule();
      if (!force && (pendingSlot === epochSlot || (!dirty && live.current))) return;

      const request = ++sequence;
      pendingSlot = epochSlot;
      dirty = false;
      try {
        const data = await window.steamDock.guard.codesSnapshot();
        if (disposed || request !== sequence) return;
        updateTime(data.timeOffsetSec, data.timeSyncedAt);
        if (data.epochSlot === getGuardTime(Date.now(), offset.current).epochSlot) {
          const value = { key, data };
          live.current = value;
          setSnapshot(value);
          schedule();
        } else {
          live.current = null;
          setSnapshot(null);
          schedule(RETRY_DELAY_MS);
        }
      } catch {
        if (!disposed && request === sequence) {
          dirty = true;
          schedule(RETRY_DELAY_MS);
        }
      } finally {
        if (request === sequence) pendingSlot = null;
      }
    };

    function check() {
      if (document.visibilityState === 'hidden') clearTimeout(timer);
      else void load();
    }

    refresh.current = () => load(true);
    applySync.current = async (info) => {
      if (!info.ok) return;
      updateTime(info.offsetSec, info.syncedAt);
      // A response for the old offset must not override this synchronization.
      sequence++;
      pendingSlot = null;
      await load(true);
    };
    const offTimeSynced = window.steamDock.guard.onTimeSynced((info) => { void applySync.current(info); });
    if (active) document.addEventListener('visibilitychange', check);
    check();
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      offTimeSynced();
    };
  }, [key]);

  const syncTime = useCallback(async () => {
    setSyncingTime(true);
    try {
      const result = await window.steamDock.guard.syncTime();
      await applySync.current(result);
      return result;
    } finally {
      setSyncingTime(false);
    }
  }, []);

  const getCurrentCode = useCallback((entryId: string) => {
    const value = live.current;
    return value?.key === key &&
      value.data.epochSlot === getGuardTime(Date.now(), offset.current).epochSlot
      ? value.data.codes[entryId] ?? null : null;
  }, [key]);

  const refreshCodes = useCallback(() => refresh.current(), []);

  return {
    codes: snapshot?.key === key && snapshot.data.epochSlot === getGuardTime(Date.now(), time.offsetSec).epochSlot
      ? snapshot.data.codes : EMPTY_CODES,
    timeOffsetSec: time.offsetSec,
    timeSyncedAt: time.syncedAt,
    syncingTime,
    getCurrentCode,
    refreshCodes,
    syncTime,
  };
};
