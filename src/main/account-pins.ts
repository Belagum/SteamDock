import type { AccountPinKey, AccountPinRequest } from '@shared/types';
import type { StoredStandaloneGuard, StoredSteamAccount } from './steam/index';
import { inspectSteamJwt } from './steam/token';

export interface PersistedPins {
  bySteamId: Record<string, { pinnedAt: number; retainForPc: boolean }>;
  byVaultId: Record<string, number>;
  byGuardId: Record<string, number>;
}

interface PinRecords {
  accounts: StoredSteamAccount[];
  guards?: StoredStandaloneGuard[];
}

type PinRecord = StoredSteamAccount | StoredStandaloneGuard;
type Pin = PersistedPins['bySteamId'][string];
export type PinTransfer = readonly [from: PinRecord, to: PinRecord | null];

export const isSteamId64 = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 17 && /^\d{17}$/.test(value);

export const normalizePinLogin = (login: string): string => login.trim().toLowerCase();
export const pcPinKey = (steamId: string): AccountPinKey => `steam:${steamId}`;
export const steamIdFromPinKey = (key: AccountPinKey): string | null =>
  key.startsWith('steam:') ? key.slice(6) : null;

export const resolvePinKey = (record: PinRecord): AccountPinKey => {
  const isVault = 'authKind' in record;
  const guard = record.guard;
  const subjects = [
    record.steamId,
    guard?.steamId,
    isVault && record.authKind === 'token' ? inspectSteamJwt(record.secret)?.steamId : null,
    guard?.mobileRefreshToken ? inspectSteamJwt(guard.mobileRefreshToken)?.steamId : null,
  ].filter((value) => value != null);
  const steamId = subjects[0];
  return isSteamId64(steamId) && subjects.every((value) => value === steamId)
    ? pcPinKey(steamId)
    : `${isVault ? 'vault' : 'guard'}:${record.id}`;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const isPinRequest = (value: unknown): value is AccountPinRequest => {
  if (!isRecord(value)) return false;
  const { source, id, expectedKey, expectedLogin, pinned } = value;
  const fields = ['source', 'id', 'expectedKey', 'pinned'];
  if (source !== 'pc') fields.push('expectedLogin');
  if (Object.keys(value).length !== fields.length || !fields.every((field) => Object.hasOwn(value, field)) ||
      typeof pinned !== 'boolean' || typeof id !== 'string' || !id || typeof expectedKey !== 'string') return false;
  if (source === 'pc') return isSteamId64(id) && expectedKey === pcPinKey(id);
  if (source !== 'vault' && source !== 'guard') return false;
  return typeof expectedLogin === 'string' && (
    (expectedKey.startsWith('steam:') && isSteamId64(expectedKey.slice(6))) ||
    expectedKey === `vault:${id}` ||
    (source === 'guard' && expectedKey === `guard:${id}`)
  );
};

export const emptyPins = (): PersistedPins => ({
  bySteamId: Object.create(null),
  byVaultId: Object.create(null),
  byGuardId: Object.create(null),
});

export const copyPins = (pins?: PersistedPins): PersistedPins => {
  const copy = emptyPins();
  Object.assign(copy.bySteamId, pins?.bySteamId);
  Object.assign(copy.byVaultId, pins?.byVaultId);
  Object.assign(copy.byGuardId, pins?.byGuardId);
  return copy;
};

const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const ownedSteamIds = (records: PinRecords): Set<string> => {
  const owners = new Set<string>();
  for (const record of [...records.accounts, ...(records.guards ?? [])]) {
    const steamId = steamIdFromPinKey(resolvePinKey(record));
    if (steamId !== null) owners.add(steamId);
  }
  return owners;
};

export const readPins = (raw: unknown, records: PinRecords): PersistedPins => {
  const pins = emptyPins();
  if (!isRecord(raw)) return pins;
  const ownMap = (key: keyof PersistedPins) => {
    const map = Object.hasOwn(raw, key) ? raw[key] : undefined;
    return isRecord(map) ? map : {};
  };
  const owners = ownedSteamIds(records);
  for (const [id, pin] of Object.entries(ownMap('bySteamId'))) {
    if (isSteamId64(id) && isRecord(pin) &&
        Object.hasOwn(pin, 'pinnedAt') && isTimestamp(pin.pinnedAt) &&
        Object.hasOwn(pin, 'retainForPc') && typeof pin.retainForPc === 'boolean' &&
        (pin.retainForPc || owners.has(id))) {
      pins.bySteamId[id] = { pinnedAt: pin.pinnedAt, retainForPc: pin.retainForPc };
    }
  }
  const readRecordPins = (map: Record<string, unknown>, rows: PinRecord[], dest: Record<string, number>) => {
    for (const { id } of rows) {
      if (typeof id === 'string' && id && Object.hasOwn(map, id) && isTimestamp(map[id])) dest[id] = map[id];
    }
  };
  readRecordPins(ownMap('byVaultId'), records.accounts, pins.byVaultId);
  readRecordPins(ownMap('byGuardId'), records.guards ?? [], pins.byGuardId);
  const timestamps = [
    ...Object.values(pins.bySteamId).map((pin) => pin.pinnedAt),
    ...Object.values(pins.byVaultId),
    ...Object.values(pins.byGuardId),
  ];
  if (timestamps.some((time) => time > Number.MAX_SAFE_INTEGER - 1_000_000)) {
    const ranks = new Map([...new Set(timestamps)].sort((a, b) => a - b).map((time, index) => [time, index + 1]));
    for (const pin of Object.values(pins.bySteamId)) pin.pinnedAt = ranks.get(pin.pinnedAt)!;
    for (const map of [pins.byVaultId, pins.byGuardId]) {
      for (const [id, time] of Object.entries(map)) map[id] = ranks.get(time)!;
    }
  }
  return pins;
};

const recordPinMap = (pins: PersistedPins, key: AccountPinKey) =>
  key.startsWith('vault:') ? pins.byVaultId : pins.byGuardId;

export const getPin = (pins: PersistedPins | undefined, key: AccountPinKey): Pin | undefined => {
  if (!pins) return undefined;
  const steamId = steamIdFromPinKey(key);
  if (steamId !== null) return pins.bySteamId[steamId];
  const pinnedAt = recordPinMap(pins, key)[key.slice(6)];
  return pinnedAt === undefined ? undefined : { pinnedAt, retainForPc: false };
};

export const pinView = (pins: PersistedPins | undefined, pinKey: AccountPinKey) =>
  ({ pinKey, pinnedAt: getPin(pins, pinKey)?.pinnedAt ?? null });

export const putPin = (pins: PersistedPins, key: AccountPinKey, pin: Pin | undefined): void => {
  const steamId = steamIdFromPinKey(key);
  if (steamId !== null) {
    if (pin) pins.bySteamId[steamId] = pin;
    else delete pins.bySteamId[steamId];
  } else {
    const map = recordPinMap(pins, key);
    if (pin) map[key.slice(6)] = pin.pinnedAt;
    else delete map[key.slice(6)];
  }
};

export const nextPinnedAt = (pins: PersistedPins): number => {
  let latest = 0;
  for (const pin of Object.values(pins.bySteamId)) latest = Math.max(latest, pin.pinnedAt);
  for (const time of Object.values(pins.byVaultId)) latest = Math.max(latest, time);
  for (const time of Object.values(pins.byGuardId)) latest = Math.max(latest, time);
  return Math.max(Date.now(), latest + 1);
};

export const retireSteamPin = (pins: PersistedPins, records: PinRecords, steamId: string): void => {
  const pin = pins.bySteamId[steamId];
  if (!pin || pin.retainForPc) return;
  const key = pcPinKey(steamId);
  const representsPin = (record: PinRecord) => resolvePinKey(record) === key;
  if (!records.accounts.some(representsPin) && !records.guards?.some(representsPin)) delete pins.bySteamId[steamId];
};

export const reconcilePins = (
  previous: PinRecords & { pins?: PersistedPins },
  next: PinRecords,
  transfers: readonly PinTransfer[] = [],
  confirmedPcSteamId?: string,
): PersistedPins => {
  const pins = copyPins(previous.pins);
  if (!Object.keys(pins.bySteamId).length && !Object.keys(pins.byVaultId).length &&
      !Object.keys(pins.byGuardId).length) return pins;

  if (confirmedPcSteamId && pins.bySteamId[confirmedPcSteamId]) {
    pins.bySteamId[confirmedPcSteamId] = { ...pins.bySteamId[confirmedPcSteamId], retainForPc: true };
  }
  const destinations = new Map(transfers);
  const vaultById = new Map(next.accounts.map((account) => [account.id, account]));
  const guardById = new Map(next.guards?.map((guard) => [guard.id, guard]));
  const owners = ownedSteamIds(next);
  const retiredSteamIds = new Set<string>();

  for (const from of [...previous.accounts, ...(previous.guards ?? [])]) {
    const to = destinations.has(from) ? destinations.get(from) :
      ('authKind' in from ? vaultById : guardById).get(from.id);
    if (from === to) continue;
    if (!to || ('authKind' in from) !== ('authKind' in to)) {
      delete ('authKind' in from ? pins.byVaultId : pins.byGuardId)[from.id];
    }
    const oldKey = resolvePinKey(from);
    const newKey = to && resolvePinKey(to);
    if (oldKey === newKey) continue;
    const pin = getPin(previous.pins, oldKey);
    if (!pin) continue;
    const oldSteamId = steamIdFromPinKey(oldKey);
    if (oldSteamId !== null) retiredSteamIds.add(oldSteamId);
    else putPin(pins, oldKey, undefined);
    if (newKey) {
      if (oldSteamId !== null && (
        steamIdFromPinKey(newKey) !== null || owners.has(oldSteamId) || pins.bySteamId[oldSteamId]?.retainForPc
      )) continue;
      const current = getPin(pins, newKey);
      putPin(pins, newKey, {
        pinnedAt: Math.max(pin.pinnedAt, current?.pinnedAt ?? 0),
        retainForPc: current?.retainForPc ?? false,
      });
    }
  }
  for (const steamId of retiredSteamIds) {
    if (!owners.has(steamId) && !pins.bySteamId[steamId]?.retainForPc) delete pins.bySteamId[steamId];
  }
  return pins;
};
