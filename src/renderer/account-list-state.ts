import type { AccountCheckResult, SteamAccountView } from '@shared/types';

export const selectedRowIndex = (ids: readonly string[], selectedId: string | null, previousIndex: number): number => {
  if (!ids.length) return -1;
  if (selectedId === null) return 0;
  const index = ids.indexOf(selectedId);
  return index < 0 ? Math.min(previousIndex, ids.length - 1) : index;
};

type CommittedPin = Pick<SteamAccountView, 'pinKey' | 'pinnedAt'>;

export const applyCommittedPin = <T extends CommittedPin>(
  rows: T[], pin: CommittedPin,
): T[] => rows.map((row) => row.pinKey === pin.pinKey ? { ...row, pinnedAt: pin.pinnedAt } : row);

export const newerProgressCheck = (
  progress: ReadonlySet<AccountCheckResult>,
  current: AccountCheckResult | null,
  incoming: AccountCheckResult | null,
): AccountCheckResult | null =>
  current && progress.has(current) && (!incoming || current.checkedAt >= incoming.checkedAt) ? current : null;
