import { getGuardTime } from '@shared/guard-time';
import { useSyncExternalStore } from 'react';
import { secondClock } from '../sharedClock';

export const useGuardRemainingSeconds = (offset: number) => {
  const remaining = () => getGuardTime(secondClock.getSnapshot(), offset).remainingSeconds;
  return useSyncExternalStore(secondClock.subscribe, remaining, remaining);
};
