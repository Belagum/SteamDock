import type { AccountPinKey, LoginOptions, WorkshopPreferenceRequest } from '@shared/types';
import { type PinTransfer, isSteamId64, pcPinKey, resolvePinKey } from './account-pins';
import type { StoredStandaloneGuard, StoredSteamAccount } from './steam';

export const isLoginOptions = (raw: unknown): raw is LoginOptions | undefined =>
  raw === undefined || (raw !== null && typeof raw === 'object' && !Array.isArray(raw) &&
    Object.keys(raw).length === 1 && 'skipWorkshop' in raw && typeof raw.skipWorkshop === 'boolean');

export const isWorkshopPreferenceRequest = (raw: unknown): raw is WorkshopPreferenceRequest => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const { id, source, expectedKey, expectedLogin, keep } = raw as Partial<WorkshopPreferenceRequest>;
  if (Object.keys(raw).length !== 5 || typeof keep !== 'boolean' || typeof expectedLogin !== 'string' ||
      typeof id !== 'string' || !id || typeof expectedKey !== 'string') return false;
  if (source === 'pc') return isSteamId64(id) && expectedKey === pcPinKey(id);
  return source === 'vault' && (expectedKey === `vault:${id}` ||
    (expectedKey.startsWith('steam:') && isSteamId64(expectedKey.slice(6))));
};

/** Reuse the account identity behind pins, independently of whether a row is pinned. */
export const reconcileWorkshopExclusions = (
  raw: unknown,
  next: { accounts: StoredSteamAccount[]; guards?: StoredStandaloneGuard[] },
  transfers: readonly PinTransfer[] = [],
): AccountPinKey[] => {
  if (!Array.isArray(raw) || !raw.length) return [];
  const keys = new Set<AccountPinKey>();
  const provisional = new Set<string>();
  for (const key of raw) {
    if (typeof key !== 'string') continue;
    // Keep a known SteamID even when the account disappears from this PC or is re-imported.
    if (key.startsWith('steam:') && isSteamId64(key.slice(6))) keys.add(pcPinKey(key.slice(6)));
    else if (key.startsWith('vault:') || key.startsWith('guard:')) provisional.add(key);
  }
  if (!provisional.size) return [...keys];

  // An unresolved password row can gain a SteamID, be merged, or be replaced by a different identity.
  const migrate = (from: PinTransfer[0], to: PinTransfer[1]) => {
    const key = `${'authKind' in from ? 'vault' : 'guard'}:${from.id}`;
    if (provisional.delete(key) && to) keys.add(resolvePinKey(to));
  };
  for (const [from, to] of transfers) migrate(from, to);
  for (const row of next.accounts) migrate(row, row);
  for (const row of next.guards ?? []) migrate(row, row);
  return [...keys];
};
