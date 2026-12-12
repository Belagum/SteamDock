import { getGuardTime, guardSlotEndMs } from '@shared/guard-time';
import type { GuardCodeInfo, GuardCodesSnapshot, SteamTimeSyncInfo } from '@shared/types';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { secondClock } from '../sharedClock';

export interface GuardClockState {
  codes: Record<string, string>;
  timeOffsetSec: number;
  timeSyncedAt: number | null;
  syncingTime: boolean;
  getCurrentCode: (entryId: string) => Pick<GuardCodeInfo, 'code' | 'expiresAt'> | null;
  refreshCodes: () => Promise<void>;
  syncTime: () => Promise<{ ok: boolean; offsetSec: number; error?: string }>;
}

const EMPTY_CODES: Record<string, string> = {};
const RETRY_DELAY_MS = 2_000;
const noopSubscribe = () => () => {};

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
  const checkSlot = useRef(() => {});
  const applySync = useRef<(info: SteamTimeSyncInfo) => Promise<void>>(async () => {});
  const readSlot = () => getGuardTime(secondClock.getSnapshot(), time.offsetSec).epochSlot;
  const epochSlot = useSyncExternalStore(key === '[]' ? noopSubscribe : secondClock.subscribe, readSlot, readSlot);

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

    const load = async (force = false) => {
      if (disposed) return;
      if (force) {
        // A replacement may keep both the entry ID and the current time slot.
        // Invalidate even while hidden, before an older response can restore the code.
        sequence++;
        pendingSlot = null;
        dirty = true;
        live.current = null;
        setSnapshot(null);
      }
      if (!active || document.visibilityState === 'hidden') return;
      const { epochSlot } = getGuardTime(Date.now(), offset.current);
      if (live.current && live.current.data.epochSlot !== epochSlot) {
        live.current = null;
        setSnapshot(null);
      }
      if (!force && (pendingSlot === epochSlot || (!dirty && live.current))) return;

      clearTimeout(timer);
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
        } else {
          live.current = null;
          setSnapshot(null);
          timer = setTimeout(check, RETRY_DELAY_MS);
        }
      } catch {
        if (!disposed && request === sequence) {
          dirty = true;
          timer = setTimeout(check, RETRY_DELAY_MS);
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
    checkSlot.current = check;
    applySync.current = async (info) => {
      if (!info.ok) return;
      updateTime(info.offsetSec, info.syncedAt);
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

  useLayoutEffect(() => { checkSlot.current(); }, [epochSlot]);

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
    if (value?.key !== key || value.data.epochSlot !== getGuardTime(Date.now(), offset.current).epochSlot) return null;
    const code = value.data.codes[entryId];
    return code ? { code, expiresAt: guardSlotEndMs(value.data.epochSlot, offset.current) } : null;
  }, [key]);

  const refreshCodes = useCallback(() => refresh.current(), []);

  return {
    codes: snapshot?.key === key && snapshot.data.epochSlot === epochSlot
      ? snapshot.data.codes : EMPTY_CODES,
    timeOffsetSec: time.offsetSec,
    timeSyncedAt: time.syncedAt,
    syncingTime,
    getCurrentCode,
    refreshCodes,
    syncTime,
  };
};
