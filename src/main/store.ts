import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { detectLanguageFromLocale, normalizeLanguage } from '@shared/i18n';
import type {
  AccountCheckResult,
  AccountPinKey,
  AccountPinRequest,
  AccountPinResult,
  AppLanguage,
  AppSettings,
  BulkImportOptions,
  BulkImportResult,
  GuardCapabilities,
  GuardEntryView,
  MafileImportRequestItem,
  MafileImportResult,
  MafileItemResult,
  SteamAccountInput,
  SteamAccountView,
  TokenPlatform,
  WorkshopPreferenceRequest,
  WorkshopPreferenceResult,
} from '@shared/types';
import { app, safeStorage } from 'electron';
import {
  type PersistedPins,
  type PinTransfer,
  copyPins,
  emptyPins,
  getPin,
  nextPinnedAt,
  normalizePinLogin,
  pcPinKey,
  pinView,
  putPin,
  readPins,
  reconcilePins,
  resolvePinKey,
  retireSteamPin,
  steamIdFromPinKey,
} from './account-pins';
import { m, setMainLanguage } from './i18n';
import type {
  StoredGuardData,
  StoredStandaloneGuard,
  StoredSteamAccount,
} from './steam/index';
import {
  type ParsedGuardInput,
  deriveDeviceId,
  parseGuardInput,
} from './steam/mafile';
import { normalizeSteamDir, samePath } from './steam/paths';
import { inspectSteamJwt, parseSteamTokenInput } from './steam/token';
import { reconcileWorkshopExclusions } from './workshop-preferences';

interface PersistedData {
  version: 1;
  settings: AppSettings;
  accounts: StoredSteamAccount[];
  guards?: StoredStandaloneGuard[];
  pcChecks?: Record<string, AccountCheckResult>;
  pins?: PersistedPins;
  workshopExclusions?: AccountPinKey[];
}

export type GuardTarget =
  | {
      id: string;
      source: 'account';
      account: StoredSteamAccount;
      guard: StoredGuardData | null;
      label: string;
      login: string;
      steamId: string | null;
    }
  | {
      id: string;
      source: 'standalone';
      account: null;
      standalone: StoredStandaloneGuard;
      guard: StoredGuardData;
      label: string;
      login: string;
      steamId: string | null;
    }
  | {
      id: string;
      source: 'pc';
      account: null;
      guard: null;
      label: string;
      login: string;
      steamId: string;
      hasSavedSession: boolean;
    };

const detectSystemLanguage = (): AppLanguage => {
  const locale =
    (typeof app.getLocale === 'function' ? app.getLocale() : '') ||
    Intl.DateTimeFormat().resolvedOptions().locale ||
    'en';
  return detectLanguageFromLocale(locale);
};

const makeDefaultSettings = (): AppSettings => ({
  steamPath: null,
  steamPaths: [],
  steamInvisible: false,
  unsubscribeWorkshopOnLogin: false,
  minimizeToTray: false,
  language: detectSystemLanguage(),
});

let cache: PersistedData | null = null;
let loading: Promise<PersistedData> | null = null;
let pendingWrite = Promise.resolve();
let lastPinnedAt = 0;

// A protected first sign-in can finish in Steam even when the vault rename fails.
// Keep only the verified ID pair until the provisional key is saved or removed.
const pendingWorkshopIds = new Map<AccountPinKey, string>();
const workshopKeys = (data: PersistedData) => {
  const keys = new Set(data.workshopExclusions);
  for (const [provisional, steamId] of pendingWorkshopIds) {
    if (keys.has(provisional)) keys.add(pcPinKey(steamId));
  }
  return keys;
};

const dataFilePath = () => join(app.getPath('userData'), 'steamdock-vault.dat');

const withVaultWrite = <Args extends unknown[], Result>(
  mutate: (...args: Args) => Promise<Result>,
) => (...args: Args): Promise<Result> => {
  const write = pendingWrite.then(() => mutate(...args));
  pendingWrite = write.then(() => {}, () => {});
  return write;
};

const encryptionAvailable = (): boolean =>
  safeStorage.isEncryptionAvailable() &&
  (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');

const assertVaultEncryption = (): void => {
  if (!encryptionAvailable()) {
    throw new Error(m(
      'Недоступно системное шифрование. Подключите системное хранилище ключей, чтобы сохранить изменения.',
      'System encryption is unavailable. Unlock or configure the system key store to save changes.',
    ));
  }
};

export const assertVaultWritable = async (): Promise<void> => {
  assertVaultEncryption();
  const dir = dirname(dataFilePath());
  await fs.mkdir(dir, { recursive: true });
  const probe = join(dir, '.steamdock-write-' + randomUUID());
  try {
    const file = await fs.open(probe, 'wx', 0o600);
    try {
      safeStorage.encryptString('SteamDock vault write check');
    } finally {
      await file.close();
      await fs.unlink(probe);
    }
  } catch (cause) {
    throw new Error(m(
      'Не удалось подготовить хранилище SteamDock для записи',
      'Could not prepare the SteamDock vault for writing',
    ), { cause });
  }
};

const saveData = async (
  data: PersistedData,
  cancellation?: { canWrite: () => boolean; previous: PersistedData },
): Promise<boolean> => {
  if (cancellation && !cancellation.canWrite()) return false;
  assertVaultEncryption();
  let encrypted: Buffer;
  try {
    encrypted = safeStorage.encryptString(JSON.stringify(data));
  } catch (err) {
    throw new Error(
      m('Не удалось зашифровать хранилище SteamDock', 'Could not encrypt the SteamDock vault'),
      { cause: err },
    );
  }
  const target = dataFilePath();
  const tmp = target + '.' + randomUUID() + '.tmp';
  await fs.mkdir(dirname(target), { recursive: true });
  try {
    await fs.writeFile(tmp, Buffer.concat([Buffer.from('SDV1'), encrypted]), {
      flag: 'wx',
      mode: 0o600,
    });
    if (cancellation && !cancellation.canWrite()) {
      await fs.unlink(tmp);
      return false;
    }
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
  if (cancellation && !cancellation.canWrite()) {
    // Cancellation may arrive while the atomic rename is already in progress.
    await saveData(cancellation.previous);
    return false;
  }
  cache = data;
  for (const key of pendingWorkshopIds.keys()) {
    if (!data.workshopExclusions?.includes(key)) pendingWorkshopIds.delete(key);
  }
  return true;
};

const reconcileAccountPreferences = (
  data: PersistedData,
  next: PersistedData,
  transfers?: readonly PinTransfer[],
  confirmedPcSteamId?: string,
) => {
  next.pins = reconcilePins(data, next, transfers, confirmedPcSteamId);
  if (data.workshopExclusions?.length) {
    next.workshopExclusions = reconcileWorkshopExclusions(data.workshopExclusions, next, transfers);
  }
};

const saveRecordChanges = async (
  data: PersistedData,
  changes: Pick<Partial<PersistedData>, 'accounts' | 'guards'>,
  transfers?: readonly PinTransfer[],
  confirmedPcSteamId?: string,
): Promise<PersistedData> => {
  const next = { ...data, ...changes };
  reconcileAccountPreferences(data, next, transfers, confirmedPcSteamId);
  await saveData(next);
  return next;
};

const normalizeStoredGuard = (
  raw: StoredGuardData | null | undefined,
  legacySharedSecret: string | null,
  fallback: { login: string; steamId: string | null; createdAt: number },
): StoredGuardData | null => {
  if (raw && typeof raw === 'object' && typeof raw.sharedSecret === 'string' && raw.sharedSecret) {
    return {
      sharedSecret: raw.sharedSecret,
      identitySecret: raw.identitySecret ?? null,
      deviceId: raw.deviceId ?? null,
      revocationCode: raw.revocationCode ?? null,
      serialNumber: raw.serialNumber ?? null,
      tokenGid: raw.tokenGid ?? null,
      secret1: raw.secret1 ?? null,
      uri: raw.uri ?? null,
      accountName: raw.accountName ?? (fallback.login || null),
      steamId: raw.steamId ?? fallback.steamId ?? null,
      serverTime: typeof raw.serverTime === 'number' ? raw.serverTime : null,
      status: typeof raw.status === 'number' ? raw.status : null,
      ...(raw.pendingFinalize ? { pendingFinalize: true } : {}),
      mobileRefreshToken: raw.mobileRefreshToken ?? null,
      addedAt: typeof raw.addedAt === 'number' ? raw.addedAt : fallback.createdAt,
    };
  }
  if (legacySharedSecret) {
    return {
      sharedSecret: legacySharedSecret,
      identitySecret: null,
      deviceId: fallback.steamId ? deriveDeviceId(fallback.steamId) : null,
      revocationCode: null,
      serialNumber: null,
      tokenGid: null,
      secret1: null,
      uri: null,
      accountName: fallback.login || null,
      steamId: fallback.steamId ?? null,
      serverTime: null,
      status: null,
      mobileRefreshToken: null,
      addedAt: fallback.createdAt,
    };
  }
  return null;
};

export const steamIdMismatch = (expected: string | null | undefined, actual: string | null | undefined): boolean =>
  Boolean(expected && actual && expected !== actual);

export const steamIdMismatchMessage = (): string =>
  m('SteamID не совпадает. Токен или maFile принадлежит другому аккаунту.',
    'SteamID mismatch. The token or maFile belongs to a different account.');

const guardIdentityError = (
  expected: string | null | undefined,
  guard: ParsedGuardInput,
): boolean => Boolean(guard.sessionTokenMismatch) || steamIdMismatch(expected, guard.steamId);

const storedAccountSteamId = (account: StoredSteamAccount): string | null =>
  account.steamId ?? account.guard?.steamId ??
  (account.authKind === 'token' ? inspectSteamJwt(account.secret)?.steamId ?? null : null);

export const accountSteamIdMismatch = (account: StoredSteamAccount, steamId: string): boolean => {
  const token = account.guard?.mobileRefreshToken;
  return (account.steamId != null && account.steamId !== steamId) ||
    steamIdMismatch(account.guard?.steamId, steamId) ||
    steamIdMismatch(token ? inspectSteamJwt(token)?.steamId : null, steamId);
};

export const isLoginSnapshotCurrent = (
  signedIn: StoredSteamAccount,
  current: StoredSteamAccount | null | undefined,
  resolvedSteamId?: string,
): current is StoredSteamAccount =>
  Boolean(current &&
    current.id === signedIn.id &&
    current.login.toLowerCase() === signedIn.login.toLowerCase() &&
    current.authKind === signedIn.authKind &&
    current.secret === signedIn.secret &&
    current.sharedSecret === signedIn.sharedSecret &&
    (current.guard?.mobileRefreshToken ?? null) === (signedIn.guard?.mobileRefreshToken ?? null) &&
    (resolvedSteamId === undefined || !accountSteamIdMismatch(current, resolvedSteamId)));

const withGuardSteamId = (account: StoredSteamAccount, steamId: string | null): StoredSteamAccount =>
  account.steamId == null && steamId !== null
    ? { ...account, steamId, ...(account.authKind === 'password' ? { steamIdFromGuard: true } : {}) }
    : account;

const withVerifiedSteamId = (account: StoredSteamAccount, steamId: string): StoredSteamAccount => {
  const updated = { ...account, steamId };
  if (updated.authKind === 'password') {
    updated.steamIdFromGuard = false;
  } else {
    delete updated.steamIdFromGuard;
  }
  return updated;
};

const withoutGuardSteamId = (account: StoredSteamAccount): StoredSteamAccount => {
  if (account.authKind !== 'password' || account.steamIdFromGuard !== true) return account;
  const updated = { ...account, steamId: null };
  delete updated.steamIdFromGuard;
  return updated;
};

export const buildStoredGuardFromParsed = (
  parsed: ParsedGuardInput,
  opts?: {
    existing?: StoredGuardData | null;
    login?: string;
    steamId?: string | null;
  },
): StoredGuardData => {
  const existing = opts?.existing ?? null;
  const sameSecret = existing !== null && existing.sharedSecret === parsed.sharedSecret;
  const steamId = parsed.steamId ?? (sameSecret ? existing.steamId : null) ?? opts?.steamId ?? null;
  const mobileRefreshToken =
    parsed.sessionRefreshToken ?? (sameSecret ? existing.mobileRefreshToken : null);
  const pendingFinalize = parsed.pendingFinalize ?? (sameSecret ? existing.pendingFinalize : undefined);
  const accountName =
    parsed.accountName ?? (sameSecret ? existing.accountName : null) ?? (opts?.login || null);

  return {
    sharedSecret: parsed.sharedSecret,
    identitySecret: parsed.identitySecret ?? (sameSecret ? existing.identitySecret : null),
    deviceId:
      parsed.deviceId ??
      (sameSecret ? existing.deviceId : null) ??
      (steamId ? deriveDeviceId(steamId) : null),
    revocationCode: parsed.revocationCode ?? (sameSecret ? existing.revocationCode : null),
    serialNumber: parsed.serialNumber ?? (sameSecret ? existing.serialNumber : null),
    tokenGid: parsed.tokenGid ?? (sameSecret ? existing.tokenGid : null),
    secret1: parsed.secret1 ?? (sameSecret ? existing.secret1 : null),
    uri: parsed.uri ?? (sameSecret ? existing.uri : null),
    accountName,
    steamId,
    serverTime: parsed.serverTime ?? (sameSecret ? existing.serverTime : null),
    status: parsed.status ?? (sameSecret ? existing.status : null),
    ...(pendingFinalize ? { pendingFinalize: true } : {}),
    mobileRefreshToken: mobileRefreshToken &&
      !steamIdMismatch(steamId, inspectSteamJwt(mobileRefreshToken)?.steamId) ? mobileRefreshToken : null,
    addedAt: Date.now(),
  };
};

const getAccountTokenPlatform = (acc: StoredSteamAccount): TokenPlatform | null => {
  if (acc.authKind !== 'token') return null;
  return inspectSteamJwt(acc.secret)?.platform ?? 'unknown';
};

export const computeGuardCapabilities = (
  guard: StoredGuardData | null,
  account: StoredSteamAccount | null,
): GuardCapabilities => {
  const tokenPlatform = account ? getAccountTokenPlatform(account) : null;
  const sessionPlatform = guard?.mobileRefreshToken
    ? (inspectSteamJwt(guard.mobileRefreshToken)?.platform ?? 'unknown')
    : null;

  const hasMobileSession = sessionPlatform === 'mobile' || tokenPlatform === 'mobile';
  const hasWebSession =
    hasMobileSession ||
    sessionPlatform === 'web' ||
    sessionPlatform === 'client' ||
    tokenPlatform === 'web' ||
    tokenPlatform === 'client' ||
    account?.authKind === 'password';

  return {
    hasTotp: Boolean(guard?.sharedSecret),
    hasConfirmations: Boolean(guard?.identitySecret),
    hasRevocationCode: Boolean(guard?.revocationCode),
    hasMobileSession,
    hasCachedMobileSession: Boolean(guard?.mobileRefreshToken),
    hasWebSession,
    pendingFinalize: Boolean(guard?.pendingFinalize),
  };
};

const decodeVault = (raw: Buffer): { data: PersistedData; legacy: boolean } => {
  const magic = raw.subarray(0, 4).toString('ascii');
  if (magic !== 'SDV1' && magic !== 'SDJ1') throw new Error('Unrecognized vault format');
  const body = raw.subarray(4);
  const legacy = magic === 'SDJ1';
  const parsed = JSON.parse(
    legacy ? body.toString('utf8') : safeStorage.decryptString(body),
  ) as PersistedData;
  if (
    parsed?.version !== 1 ||
    !Array.isArray(parsed.accounts) ||
    !parsed.settings ||
    typeof parsed.settings !== 'object' ||
    Array.isArray(parsed.settings)
  ) {
    throw new Error('Invalid vault structure');
  }

  const defaults = makeDefaultSettings();
  const guards = Array.isArray(parsed.guards)
    ? parsed.guards
        .filter((g) => g && typeof g === 'object' && typeof g.id === 'string' && g.guard?.sharedSecret)
        .map((g) => {
          const normalized = normalizeStoredGuard(g.guard, g.guard.sharedSecret, {
            login: g.login ?? '',
            steamId: g.steamId ?? null,
            createdAt: typeof g.createdAt === 'number' ? g.createdAt : Date.now(),
          })!;
          return {
            ...g,
            label: g.label || g.login || normalized.accountName || 'Steam Guard',
            login: g.login || normalized.accountName || '',
            steamId: g.steamId ?? normalized.steamId ?? null,
            note: g.note ?? '',
            guard: normalized,
            createdAt: typeof g.createdAt === 'number' ? g.createdAt : Date.now(),
          };
        })
    : [];

  return {
    legacy,
    data: {
      ...parsed,
      settings: {
        ...defaults,
        ...parsed.settings,
        steamInvisible: parsed.settings.steamInvisible === true,
        unsubscribeWorkshopOnLogin: parsed.settings.unsubscribeWorkshopOnLogin === true,
        language: normalizeLanguage(parsed.settings.language) ?? defaults.language,
      },
      guards,
      pcChecks: parsed.pcChecks ?? {},
    },
  };
};

const readVault = async (): Promise<PersistedData> => {
  const defaults = makeDefaultSettings();
  setMainLanguage(defaults.language);
  let raw: Buffer;
  try {
    raw = await fs.readFile(dataFilePath());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      cache = { version: 1, settings: defaults, accounts: [], guards: [], pins: emptyPins() };
      return cache;
    }
    throw new Error(
      m(
        'Не удалось прочитать хранилище SteamDock. Проверьте доступ к файлу steamdock-vault.dat.',
        'Could not read the SteamDock vault. Check access to steamdock-vault.dat.',
      ),
      { cause: err },
    );
  }

  let data: PersistedData;
  let legacy: boolean;
  try {
    ({ data, legacy } = decodeVault(raw));
    // Repair older entries that stored a Steam JWT as a password and hydrate full guard object.
    data.accounts = data.accounts.map((acc) => {
      if (!acc || typeof acc.secret !== 'string') throw new Error('Invalid vault account');
      let next = acc;
      if (acc.authKind === 'password') {
        const parsed = parseSteamTokenInput(acc.secret);
        if (parsed?.steamId) {
          next = withVerifiedSteamId({
            ...acc,
            authKind: 'token',
            secret: parsed.token,
            login: acc.login || parsed.login || '',
          }, acc.steamIdFromGuard === false ? acc.steamId ?? parsed.steamId : parsed.steamId);
        }
      }
      const guard = normalizeStoredGuard(next.guard, next.sharedSecret ?? null, {
        login: next.login,
        steamId: next.steamId,
        createdAt: next.createdAt,
      });
      const hasLegacyPasswordSteamId = next.authKind === 'password' &&
        next.steamIdFromGuard === undefined && next.steamId != null;
      const legacyGuardSteamId = hasLegacyPasswordSteamId &&
        next.steamId === guard?.steamId && next.lastLoginAt === null &&
        !(next.lastCheck?.status === 'ok' && next.lastCheck.steamId === next.steamId);
      return withGuardSteamId({
        ...next,
        steamId: next.steamId ?? null,
        ...(hasLegacyPasswordSteamId ? { steamIdFromGuard: legacyGuardSteamId } : {}),
        sharedSecret: guard?.sharedSecret ?? null,
        guard,
      }, guard?.steamId ?? null);
    });
    data.pins = readPins(data.pins, data);
    data.workshopExclusions = reconcileWorkshopExclusions(data.workshopExclusions, data);
  } catch (err) {
    throw new Error(
      m(
        'Не удалось открыть хранилище SteamDock. Проверьте системное хранилище ключей или восстановите файл из копии.',
        'Could not open the SteamDock vault. Check the system key store or restore the vault from a backup.',
      ),
      { cause: err },
    );
  }

  setMainLanguage(data.settings.language);
  if (legacy && encryptionAvailable()) {
    try {
      await saveData(data);
    } catch (err) {
      throw new Error(
        m(
          'Не удалось зашифровать прежнее хранилище SteamDock. Проверьте хранилище ключей и доступ к файлу.',
          'Could not encrypt the legacy SteamDock vault. Check the system key store and file permissions.',
        ),
        { cause: err },
      );
    }
  }
  cache = data;
  return data;
};

const loadData = async (): Promise<PersistedData> => {
  if (cache) return cache;
  loading ??= readVault().finally(() => {
    loading = null;
  });
  return loading;
};

const accountPreferences = (key: AccountPinKey, pins?: PersistedPins, exclusions?: ReadonlySet<AccountPinKey>) => ({
  ...pinView(pins, key),
  ...(exclusions?.has(key) && { keepWorkshopSubscriptions: true }),
});

export const toAccountView = (
  a: StoredSteamAccount, pins?: PersistedPins, exclusions?: ReadonlySet<AccountPinKey>,
): SteamAccountView => {
  const guard = a.guard ?? null;
  const hasGuard = Boolean(guard?.sharedSecret ?? a.sharedSecret);
  return {
    ...accountPreferences(resolvePinKey(a), pins, exclusions),
    id: a.id,
    label: a.label,
    login: a.login,
    steamId: a.steamId,
    authKind: a.authKind,
    tokenPlatform: getAccountTokenPlatform(a),
    hasGuard,
    guardCapabilities: hasGuard ? computeGuardCapabilities(guard, a) : null,
    note: a.note,
    createdAt: a.createdAt,
    lastLoginAt: a.lastLoginAt,
    lastCheck: a.lastCheck ?? null,
  };
};

export const toGuardEntryViewFromAccount = (a: StoredSteamAccount, pins?: PersistedPins): GuardEntryView | null => {
  const guard = a.guard ?? null;
  if (!guard) return null;
  return {
    ...pinView(pins, resolvePinKey(a)),
    id: a.id,
    source: 'account',
    accountId: a.id,
    label: a.label,
    login: a.login,
    steamId: a.steamId ?? guard.steamId,
    note: a.note,
    authKind: a.authKind,
    tokenPlatform: getAccountTokenPlatform(a),
    onPc: false,
    pcLogin: null,
    pcSteamId: null,
    hasPcSession: false,
    deviceId: guard.deviceId,
    tokenGid: guard.tokenGid,
    serialNumber: guard.serialNumber,
    hasUri: Boolean(guard.uri),
    capabilities: computeGuardCapabilities(guard, a),
    createdAt: a.createdAt,
    addedAt: guard.addedAt,
  };
};

export const toGuardEntryViewFromStandalone = (g: StoredStandaloneGuard, pins?: PersistedPins): GuardEntryView => ({
  ...pinView(pins, resolvePinKey(g)),
  id: g.id,
  source: 'standalone',
  accountId: null,
  label: g.label,
  login: g.login,
  steamId: g.steamId ?? g.guard.steamId,
  note: g.note,
  authKind: null,
  tokenPlatform: g.guard.mobileRefreshToken
    ? (inspectSteamJwt(g.guard.mobileRefreshToken)?.platform ?? 'unknown')
    : null,
  onPc: false,
  pcLogin: null,
  pcSteamId: null,
  hasPcSession: false,
  deviceId: g.guard.deviceId,
  tokenGid: g.guard.tokenGid,
  serialNumber: g.guard.serialNumber,
  hasUri: Boolean(g.guard.uri),
  capabilities: computeGuardCapabilities(g.guard, null),
  createdAt: g.createdAt,
  addedAt: g.guard.addedAt,
});

export const listAccounts = async (): Promise<SteamAccountView[]> => {
  const data = await loadData();
  const exclusions = workshopKeys(data);
  return data.accounts.map((account) => toAccountView(account, data.pins, exclusions));
};

export const listGuardEntries = async (): Promise<GuardEntryView[]> => {
  const data = await loadData();
  const fromAccounts = data.accounts
    .map((account) => toGuardEntryViewFromAccount(account, data.pins))
    .filter((v): v is GuardEntryView => v !== null);
  const fromStandalone = (data.guards ?? []).map((guard) => toGuardEntryViewFromStandalone(guard, data.pins));
  return [...fromAccounts, ...fromStandalone];
};

export const getPcPinViews = async () => {
  const data = await loadData();
  const { pins } = data;
  const exclusions = workshopKeys(data);
  return (steamId: string) => accountPreferences(pcPinKey(steamId), pins, exclusions);
};

export const setWorkshopPreference = withVaultWrite(async (
  request: WorkshopPreferenceRequest,
  isOnPc?: (steamId: string, steamPath: string | null, login: string) => Promise<boolean>,
): Promise<WorkshopPreferenceResult> => {
  const data = await loadData();
  const stale: WorkshopPreferenceResult = {
    ok: false,
    error: m('Аккаунт изменился или больше недоступен. Обновите список.', 'The account changed or is no longer available. Refresh the list.'),
  };
  const key = request.expectedKey;
  if (request.source === 'vault') {
    const account = data.accounts.find((row) => row.id === request.id);
    if (!account || normalizePinLogin(account.login) !== normalizePinLogin(request.expectedLogin) ||
        resolvePinKey(account) !== key) return stale;
  } else if (pcPinKey(request.id) !== key || !await isOnPc?.(request.id, data.settings.steamPath, request.expectedLogin)) {
    return stale;
  }

  const keys = new Set(data.workshopExclusions);
  if (workshopKeys(data).has(key) !== request.keep) {
    if (request.keep) keys.add(key);
    else {
      keys.delete(key);
      for (const [provisional, steamId] of pendingWorkshopIds) {
        if (pcPinKey(steamId) === key) keys.delete(provisional);
      }
    }
    await saveData({ ...data, workshopExclusions: [...keys] });
  }
  return { ok: true, key, keep: request.keep };
});

export const setAccountPin = withVaultWrite(async (
  request: AccountPinRequest,
  isOnPc?: (steamId: string, steamPath: string | null) => Promise<boolean>,
): Promise<AccountPinResult> => {
  const data = await loadData();
  const stale: AccountPinResult = {
    ok: false,
    error: m('Аккаунт изменился или больше недоступен. Обновите список.', 'The account changed or is no longer available. Refresh the list.'),
  };
  let pinKey = request.expectedKey;
  if (request.source !== 'pc') {
    const account = data.accounts.find((a) => a.id === request.id);
    const target = request.source === 'vault' ? account :
      (account?.guard ? account : data.guards?.find((g) => g.id === request.id));
    if (!target || normalizePinLogin(target.login) !== normalizePinLogin(request.expectedLogin)) return stale;
    pinKey = resolvePinKey(target);
    if (pinKey !== request.expectedKey) return stale;
  } else {
    pinKey = pcPinKey(request.id);
    if (pinKey !== request.expectedKey) return stale;
  }
  const steamId = steamIdFromPinKey(pinKey);
  const onPc = steamId !== null && (request.source === 'pc' || request.pinned)
    ? await isOnPc?.(steamId, data.settings.steamPath)
    : false;
  if (request.source === 'pc' && !onPc) return stale;

  const existing = getPin(data.pins, pinKey);
  if (!request.pinned && !existing) return { ok: true, pinKey, pinnedAt: null };
  if (request.pinned && existing && (!onPc || existing.retainForPc)) {
    return { ok: true, pinKey, pinnedAt: existing.pinnedAt };
  }
  const pins = copyPins(data.pins);
  const pinnedAt = request.pinned ? existing?.pinnedAt ?? Math.max(nextPinnedAt(pins), lastPinnedAt + 1) : null;
  if (pinnedAt !== null && !Number.isSafeInteger(pinnedAt)) {
    return { ok: false, error: m('Не удалось назначить время закрепления', 'Could not assign a pin timestamp') };
  }
  putPin(pins, pinKey, pinnedAt === null ? undefined : {
    pinnedAt, retainForPc: Boolean(onPc || existing?.retainForPc),
  });
  await saveData({ ...data, pins });
  lastPinnedAt = Math.max(lastPinnedAt, pinnedAt ?? 0, existing?.pinnedAt ?? 0);
  return { ok: true, pinKey, pinnedAt };
});

export const getGuardTarget = async (id: string): Promise<GuardTarget | null> => {
  const data = await loadData();
  const acc = data.accounts.find((a) => a.id === id);
  if (acc) {
    return {
      id: acc.id,
      source: 'account',
      account: acc,
      guard: acc.guard ?? null,
      label: acc.label,
      login: acc.login,
      steamId: storedAccountSteamId(acc),
    };
  }
  const standalone = (data.guards ?? []).find((g) => g.id === id);
  if (standalone) {
    return {
      id: standalone.id,
      source: 'standalone',
      account: null,
      standalone,
      guard: standalone.guard,
      label: standalone.label,
      login: standalone.login,
      steamId: standalone.steamId ?? standalone.guard.steamId ?? null,
    };
  }
  return null;
};

export const getAllGuardTargets = async (): Promise<GuardTarget[]> => {
  const data = await loadData();
  const out: GuardTarget[] = [];
  for (const acc of data.accounts) {
    if (!acc.guard) continue;
    out.push({
      id: acc.id,
      source: 'account',
      account: acc,
      guard: acc.guard,
      label: acc.label,
      login: acc.login,
      steamId: storedAccountSteamId(acc),
    });
  }
  for (const standalone of data.guards ?? []) {
    out.push({
      id: standalone.id,
      source: 'standalone',
      account: null,
      standalone,
      guard: standalone.guard,
      label: standalone.label,
      login: standalone.login,
      steamId: standalone.steamId ?? standalone.guard.steamId ?? null,
    });
  }
  return out;
};

export const getStoredAccount = async (id: string): Promise<StoredSteamAccount | null> => {
  const data = await loadData();
  return data.accounts.find((a) => a.id === id) ?? null;
};

export const verifyLoginSnapshot = withVaultWrite(
  async (signedIn: StoredSteamAccount, resolvedSteamId: string): Promise<boolean> =>
    isLoginSnapshotCurrent(signedIn, await getStoredAccount(signedIn.id), resolvedSteamId),
);

const findMatchingStandaloneGuard = (
  guards: StoredStandaloneGuard[],
  identity: { login: string; steamId: string | null },
  explicitId?: string | null,
): StoredStandaloneGuard | null => {
  if (explicitId === null) return null;
  if (explicitId) {
    return guards.find((g) => g.id === explicitId) ?? null;
  }
  if (identity.steamId) {
    const bySid = guards.find(
      (g) => g.steamId === identity.steamId || g.guard.steamId === identity.steamId,
    );
    if (bySid) return bySid;
  }
  const lower = identity.login.trim().toLowerCase();
  if (!lower) return null;
  return (
    guards.find(
      (g) =>
        g.login.trim().toLowerCase() === lower ||
        (g.guard.accountName?.trim().toLowerCase() ?? '') === lower,
    ) ?? null
  );
};

const storedGuardIdentityError = (expected: string | null | undefined, entry: StoredStandaloneGuard): boolean =>
  steamIdMismatch(expected, entry.steamId) || steamIdMismatch(expected, entry.guard.steamId) ||
  steamIdMismatch(expected, entry.guard.mobileRefreshToken
    ? inspectSteamJwt(entry.guard.mobileRefreshToken)?.steamId : null);

export const upsertAccount = withVaultWrite(
  async (
    input: SteamAccountInput,
  ): Promise<
    | { ok: true; account: SteamAccountView; linkedStandaloneGuard?: boolean; preservedOldGuardAsStandalone?: boolean }
    | { ok: false; error: string }
  > => {
    const data = await loadData();
    const existing = input.id ? (data.accounts.find((a) => a.id === input.id) ?? null) : null;

    let rawLogin = (input.login ?? '').trim();
    const rawSecret = (input.secret ?? '').trim();

    // Auto-detect "<login>:<jwt>" pasted into either field
    const parsedFromSecret = parseSteamTokenInput(rawSecret);
    const parsedFromLogin = !parsedFromSecret ? parseSteamTokenInput(rawLogin) : null;

    let secret = rawSecret || existing?.secret || '';
    let authKind: 'token' | 'password' = existing?.authKind ?? 'password';
    let steamId: string | null = existing?.steamId ?? null;

    if (parsedFromSecret) {
      secret = parsedFromSecret.token;
      authKind = 'token';
      steamId = parsedFromSecret.steamId;
      if (!rawLogin && parsedFromSecret.login) rawLogin = parsedFromSecret.login;
    } else if (parsedFromLogin) {
      secret = parsedFromLogin.token;
      authKind = 'token';
      steamId = parsedFromLogin.steamId;
      rawLogin = parsedFromLogin.login ?? '';
    } else if (rawSecret) {
      authKind = 'password';
      steamId = existing?.authKind === 'password' ? existing.steamId : null;
    }

    const clearingGuardSteamId = input.clearGuard && existing?.authKind === 'password' &&
      existing.steamIdFromGuard === true;
    const previousSteamId = existing ? storedAccountSteamId(existing) : null;
    const incomingTokenSteamId = (parsedFromSecret ?? parsedFromLogin)?.steamId;

    // Parse attached Steam Guard (now allowed for BOTH token and password accounts!).
    let parsedGuard: ParsedGuardInput | null = null;
    if (!input.clearGuard && input.guard && input.guard.trim().length > 0) {
      parsedGuard = parseGuardInput(input.guard);
      if (!parsedGuard) {
        return {
          ok: false,
          error: m(
            'Некорректный Steam Guard (вставьте maFile JSON, otpauth:// или shared_secret)',
            'Invalid Steam Guard (paste maFile JSON, otpauth://, or shared_secret)',
          ),
        };
      }
      if (!rawLogin && parsedGuard.accountName) rawLogin = parsedGuard.accountName;
    }

    if (!rawLogin) {
      return { ok: false, error: m('Укажите логин Steam', 'Enter a Steam login') };
    }
    const loginChanged =
      existing !== null && existing.login.toLowerCase() !== rawLogin.toLowerCase();
    if (loginChanged && !rawSecret && !parsedFromLogin) {
      return {
        ok: false,
        error: m(
          'Укажите пароль или токен нового аккаунта',
          'Enter a password or token for the new account',
        ),
      };
    }
    if (loginChanged && authKind === 'password') steamId = null;
    if (clearingGuardSteamId && authKind === 'password') steamId = null;
    const existingSteamId = loginChanged || clearingGuardSteamId ? null : previousSteamId;
    if (steamIdMismatch(existingSteamId, incomingTokenSteamId) ||
        (parsedGuard && guardIdentityError(steamId ?? existingSteamId, parsedGuard))) {
      return { ok: false, error: steamIdMismatchMessage() };
    }
    if (!secret) {
      return { ok: false, error: m('Укажите токен или пароль', 'Enter a token or password') };
    }
    if (authKind === 'token' && !steamId) {
      return {
        ok: false,
        error: m(
          'Токен не содержит SteamID64 — проверьте формат JWT',
          'Token does not contain SteamID64 — check JWT format',
        ),
      };
    }

    const identityChanged =
      loginChanged || Boolean(existing && steamId && existing.steamId && existing.steamId !== steamId);
    let guard: StoredGuardData | null = identityChanged ? null : (existing?.guard ?? null);
    let nextGuards = [...(data.guards ?? [])];
    let linkedGuard: StoredStandaloneGuard | null = null;
    let preservedGuard: StoredStandaloneGuard | null = null;
    if (identityChanged && existing?.guard && !input.clearGuard) {
      preservedGuard = {
        id: randomUUID(),
        label: existing.label || existing.login,
        login: existing.login,
        steamId: previousSteamId,
        note: existing.note,
        guard: existing.guard,
        createdAt: Date.now(),
      };
      nextGuards.unshift(preservedGuard);
    }

    if (input.clearGuard) {
      guard = null;
    } else if (parsedGuard) {
      guard = buildStoredGuardFromParsed(parsedGuard, {
        existing: identityChanged ? null : existing?.guard,
        login: rawLogin,
        steamId,
      });
    } else if ((!existing || input.linkStandaloneGuardId) && !guard) {
      const matched = findMatchingStandaloneGuard(
        nextGuards.filter((g) => g !== preservedGuard),
        { login: rawLogin, steamId },
        input.linkStandaloneGuardId,
      );
      if (matched) {
        if (storedGuardIdentityError(steamId ?? existingSteamId, matched)) {
          return { ok: false, error: steamIdMismatchMessage() };
        }
        guard = matched.guard;
        guard = { ...guard, steamId: guard.steamId ?? matched.steamId };
        nextGuards = nextGuards.filter((g) => g.id !== matched.id);
        linkedGuard = matched;
      }
    }

    // If the user changed the account secret on password auth, drop stale cached mobileRefreshToken
    // only when identity changed or secret changed without a new session token in maFile.
    if (
      existing &&
      guard &&
      existing.secret !== secret &&
      authKind === 'password' &&
      !linkedGuard &&
      !parsedGuard?.sessionRefreshToken
    ) {
      guard = { ...guard, mobileRefreshToken: null };
    }

    const sharedSecret = guard?.sharedSecret ?? null;
    const label = (input.label ?? '').trim() || rawLogin;
    const note = (input.note ?? '').trim();

    if (existing) {
      const updated: StoredSteamAccount = {
        ...existing,
        label,
        login: rawLogin,
        steamId,
        authKind,
        secret,
        sharedSecret,
        guard,
        note,
        lastLoginAt: identityChanged ? null : existing.lastLoginAt,
        lastCheck:
          identityChanged || existing.secret !== secret || existing.sharedSecret !== sharedSecret
            ? null
            : existing.lastCheck,
      };
      if (authKind === 'token' || steamId === null) delete updated.steamIdFromGuard;
      const saved = withGuardSteamId(updated, guard?.steamId ?? null);
      const nextAccounts = data.accounts.map((a) => (a.id === existing.id ? saved : a));
      const oldSteamId = steamIdFromPinKey(resolvePinKey(existing));
      const newSteamId = steamIdFromPinKey(resolvePinKey(saved));
      const replacesIdentity = !(oldSteamId && oldSteamId === newSteamId) && (
        loginChanged || steamIdMismatch(oldSteamId, newSteamId)
      );
      const transfers: PinTransfer[] = replacesIdentity ? [[existing, preservedGuard]] : [];
      if (linkedGuard) transfers.push([linkedGuard, saved]);
      const next = await saveRecordChanges(data, { accounts: nextAccounts, guards: nextGuards }, transfers);
      return {
        ok: true, account: toAccountView(saved, next.pins, new Set(next.workshopExclusions)), linkedStandaloneGuard: Boolean(linkedGuard),
        ...(preservedGuard ? { preservedOldGuardAsStandalone: true } : {}),
      };
    }

    const created = withGuardSteamId({
      id: randomUUID(),
      label,
      login: rawLogin,
      steamId,
      authKind,
      secret,
      sharedSecret,
      guard,
      note,
      createdAt: Date.now(),
      lastLoginAt: null,
    }, guard?.steamId ?? null);
    const next = await saveRecordChanges(data, {
      accounts: [created, ...data.accounts],
      guards: nextGuards,
    }, linkedGuard ? [[linkedGuard, created]] : []);
    return {
      ok: true, account: toAccountView(created, next.pins, new Set(next.workshopExclusions)), linkedStandaloneGuard: Boolean(linkedGuard),
    };
  },
);

const stripMafileExt = (filename: string): string =>
  basename(filename).replace(/\.(mafile|json)$/i, '').trim();

export const bulkImportAccounts = withVaultWrite(
  async (text: string, opts?: BulkImportOptions<{ content: string }>): Promise<BulkImportResult> => {
    const lines = text.split(/\r?\n/);

    let added = 0;
    let skipped = 0;
    let linkedMafiles = 0;
    let addedStandalone = 0;
    const errors: string[] = [];
    const mafileResults: MafileItemResult[] = [];
    const importedLineIndices: number[] = [];
    const data = await loadData();
    const nextAccounts = [...data.accounts];
    const nextGuards = [...(data.guards ?? [])];
    const newlyAdded = new Set<string>();
    const transfers: PinTransfer[] = [];
    const attachGuard = (target: StoredSteamAccount, guard: StoredGuardData, steamId = guard.steamId) => {
      const index = nextAccounts.findIndex((a) => a.id === target.id);
      const updated = withGuardSteamId({ ...target, guard, sharedSecret: guard.sharedSecret }, steamId);
      nextAccounts[index] = updated;
      return updated;
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (!line) continue;
      const jsonStart = line.indexOf('{');
      const parsedJwt = parseSteamTokenInput(jsonStart >= 0 ? line.slice(0, jsonStart) : line);
      if (parsedJwt) {
        if (!parsedJwt.login) {
          skipped++;
          errors.push(
            m(
              `Строка ${i + 1}: нет логина перед токеном (формат login:token)`,
              `Line ${i + 1}: missing login before token (expected login:token)`,
            ),
          );
          continue;
        }
        if (!parsedJwt.steamId) {
          skipped++;
          errors.push(
            m(`Строка ${i + 1}: токен без SteamID64`, `Line ${i + 1}: token missing SteamID64`),
          );
          continue;
        }
        // Optional trailing `:shared_secret` after JWT token
        const tokenIdx = line.indexOf(parsedJwt.token);
        const suffix =
          tokenIdx >= 0
            ? line
                .slice(tokenIdx + parsedJwt.token.length)
                .replace(/^[:;|\t\s]+/, '')
                .trim()
            : '';
        let guard: StoredGuardData | null = null;
        if (suffix) {
          const parsedSuffixGuard = parseGuardInput(suffix);
          if (!parsedSuffixGuard) {
            skipped++;
            errors.push(
              m(
                `Строка ${i + 1}: некорректный Steam Guard после токена`,
                `Line ${i + 1}: invalid Steam Guard after token`,
              ),
            );
            continue;
          }
          if (guardIdentityError(parsedJwt.steamId, parsedSuffixGuard)) {
            skipped++;
            errors.push(m('Строка ', 'Line ') + (i + 1) + '. ' + steamIdMismatchMessage());
            continue;
          }
          guard = buildStoredGuardFromParsed(parsedSuffixGuard, {
            login: parsedJwt.login,
            steamId: parsedJwt.steamId,
          });
        }
        const entry: StoredSteamAccount = {
          id: randomUUID(),
          label: parsedJwt.login,
          login: parsedJwt.login,
          steamId: parsedJwt.steamId,
          authKind: 'token',
          secret: parsedJwt.token,
          sharedSecret: guard?.sharedSecret ?? null,
          guard,
          note: '',
          createdAt: Date.now() + i,
          lastLoginAt: null,
        };
        nextAccounts.unshift(entry);
        newlyAdded.add(entry.id);
        importedLineIndices.push(i);
        added++;
        continue;
      }

      const fields = line.match(/^([^:;|\t]*)[:;|\t]([^:;|\t]*)(?:[:;|\t](.*))?$/);
      const login = fields?.[1]?.trim() ?? '';
      const password = fields?.[2]?.trim() ?? '';
      const guardRaw = fields?.[3]?.trim() ?? '';
      if (!login || !password) {
        skipped++;
        errors.push(
          m(
            `Строка ${i + 1}: ожидается формат login:token или login:password`,
            `Line ${i + 1}: expected login:token or login:password`,
          ),
        );
        continue;
      }
      let guard: StoredGuardData | null = null;
      if (guardRaw) {
        const parsedGuard = parseGuardInput(guardRaw);
        if (!parsedGuard) {
          skipped++;
          errors.push(
            m(
              'Строка ' + (i + 1) + ': некорректный Steam Guard',
              'Line ' + (i + 1) + ': invalid Steam Guard',
            ),
          );
          continue;
        }
        if (guardIdentityError(null, parsedGuard)) {
          skipped++;
          errors.push(m('Строка ', 'Line ') + (i + 1) + '. ' + steamIdMismatchMessage());
          continue;
        }
        guard = buildStoredGuardFromParsed(parsedGuard, { login });
      }
      const entry = withGuardSteamId({
        id: randomUUID(),
        label: login,
        login,
        steamId: null,
        authKind: 'password',
        secret: password,
        sharedSecret: guard?.sharedSecret ?? null,
        guard,
        note: '',
        createdAt: Date.now() + i,
        lastLoginAt: null,
      }, guard?.steamId ?? null);
      nextAccounts.unshift(entry);
      newlyAdded.add(entry.id);
      importedLineIndices.push(i);
      added++;
    }

    // Auto-match attached .maFile items to newly imported accounts, then existing vault accounts.
    if (opts?.mafiles && opts.mafiles.length > 0) {
      for (const file of opts.mafiles) {
        const rejectFile = (error: string) => {
          skipped++;
          errors.push(error);
          mafileResults.push({ ok: false, error });
        };
        const parsed = parseGuardInput(file.content);
        if (!parsed) {
          rejectFile(m(`Файл ${file.name}: некорректный maFile`, `File ${file.name}: invalid maFile`));
          continue;
        }
        const matchIn = (pool: StoredSteamAccount[]) => {
          if (parsed.steamId) {
            const bySid = pool.find((a) => a.steamId === parsed.steamId);
            if (bySid) return bySid;
          }
          const lower = parsed.accountName?.toLowerCase();
          if (lower) {
            const byName = pool.find((a) => a.login.toLowerCase() === lower);
            if (byName) return byName;
          }
          const baseLower = stripMafileExt(file.name).toLowerCase();
          if (baseLower && /^\d{17}$/.test(baseLower)) {
            return pool.find((a) => a.steamId === baseLower) ?? null;
          }
          if (baseLower) {
            return pool.find((a) => a.login.toLowerCase() === baseLower) ?? null;
          }
          return null;
        };

        const target =
          matchIn(nextAccounts.filter((a) => newlyAdded.has(a.id))) ??
          matchIn(nextAccounts.filter((a) => !a.guard || a.guard.sharedSecret === parsed.sharedSecret));

        if (guardIdentityError(target ? storedAccountSteamId(target) : null, parsed)) {
          rejectFile(file.name + '. ' + steamIdMismatchMessage());
          continue;
        }

        if (target) {
          if (target.guard && target.guard.sharedSecret !== parsed.sharedSecret) {
            rejectFile(file.name + '. ' + m('Уже привязан другой maFile', 'Another maFile is already linked'));
            continue;
          }
          const built = buildStoredGuardFromParsed(parsed, {
            existing: target.guard,
            login: target.login,
            steamId: target.steamId,
          });
          attachGuard(target, built);
          linkedMafiles++;
        } else if (opts.importUnmatchedAsStandalone) {
          const login = parsed.accountName || stripMafileExt(file.name) || 'steam_guard';
          const built = buildStoredGuardFromParsed(parsed, { login, steamId: parsed.steamId });
          nextGuards.unshift({
            id: randomUUID(),
            label: login,
            login,
            steamId: built.steamId,
            note: '',
            guard: built,
            createdAt: Date.now(),
          });
          addedStandalone++;
        } else {
          rejectFile(
            m(
              `Файл ${file.name}: не найден совпадающий аккаунт`,
              `File ${file.name}: no matching account found`,
            ),
          );
          continue;
        }
        mafileResults.push({ ok: true });
      }
    }

    // Auto-link any newly added accounts (without a guard yet) to existing standalone guards.
    for (const acc of nextAccounts.filter((a) => newlyAdded.has(a.id))) {
      if (acc.guard) continue;
      const matched = findMatchingStandaloneGuard(nextGuards, {
        login: acc.login,
        steamId: acc.steamId,
      });
      if (matched) {
        if (storedGuardIdentityError(acc.steamId, matched)) {
          errors.push(acc.login + '. ' + steamIdMismatchMessage());
          continue;
        }
        const steamId = matched.steamId ?? matched.guard.steamId;
        const linked = attachGuard(acc, { ...matched.guard, steamId: matched.guard.steamId ?? steamId }, steamId);
        nextGuards.splice(nextGuards.indexOf(matched), 1);
        transfers.push([matched, linked]);
        linkedMafiles++;
      }
    }

    if (added > 0 || linkedMafiles > 0 || addedStandalone > 0) {
      await saveRecordChanges(data, { accounts: nextAccounts, guards: nextGuards }, transfers);
    }
    return {
      added,
      skipped,
      linkedMafiles,
      addedStandalone,
      errors: errors.slice(0, 6),
      mafileResults,
      importedLineIndices,
    };
  },
);

export const importMafiles = withVaultWrite(
  async (items: MafileImportRequestItem<{ content: string }>[]): Promise<MafileImportResult> => {
    const data = await loadData();
    const nextAccounts = [...data.accounts];
    const nextGuards = [...(data.guards ?? [])];
    let linked = 0;
    let addedStandalone = 0;
    let replaced = 0;
    let skipped = 0;
    const errors: string[] = [];
    const entryIds: string[] = [];
    const mafileResults: MafileItemResult[] = [];
    const accept = (entryId: string) => {
      entryIds.push(entryId);
      mafileResults.push({ ok: true });
    };
    const reject = (error: string) => {
      skipped++;
      errors.push(error);
      mafileResults.push({ ok: false, error });
    };

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const labelHint = item.name ? stripMafileExt(item.name) : '';
      const parsed = parseGuardInput(item.content);
      if (!parsed) {
        reject(
          m(
            `${item.name ?? `Запись ${i + 1}`}: некорректный maFile / shared_secret / otpauth`,
            `${item.name ?? `Item ${i + 1}`}: invalid maFile / shared_secret / otpauth`,
          ),
        );
        continue;
      }

      const rejectMismatch = () => {
        reject((item.name ?? m('Запись ', 'Item ') + (i + 1)) + '. ' + steamIdMismatchMessage());
      };
      if (parsed.sessionTokenMismatch) {
        rejectMismatch();
        continue;
      }

      if (item.targetAccountId) {
        if (item.targetAccountId.startsWith('pc:')) {
          const pcSid = item.targetAccountId.slice(3);
          if (!/^\d{17}$/.test(pcSid) || steamIdMismatch(pcSid, item.targetSteamId) ||
              guardIdentityError(pcSid, parsed)) {
            rejectMismatch();
            continue;
          }
          const pcLogin = (item.targetLogin ?? '').trim();
          const pcLabel = (item.targetLabel ?? '').trim() || pcLogin || parsed.accountName || pcSid;
          const existingSgIdx = nextGuards.findIndex(
            (g) =>
              (pcSid && (g.steamId === pcSid || g.guard.steamId === pcSid)) ||
              (pcLogin && g.login.toLowerCase() === pcLogin.toLowerCase()),
          );
          if (existingSgIdx >= 0) {
            const sg = nextGuards[existingSgIdx]!;
            if (steamIdMismatch(pcSid, sg.steamId ?? sg.guard.steamId)) {
              rejectMismatch();
              continue;
            }
            const built = buildStoredGuardFromParsed(parsed, {
              existing: sg.guard,
              login: pcLogin || sg.login,
              steamId: pcSid || sg.steamId,
            });
            nextGuards[existingSgIdx] = {
              ...sg,
              login: pcLogin || sg.login,
              steamId: pcSid || built.steamId || sg.steamId,
              guard: built,
            };
            replaced++;
            accept(sg.id);
          } else {
            const built = buildStoredGuardFromParsed(parsed, {
              login: pcLogin || parsed.accountName || '',
              steamId: pcSid || parsed.steamId,
            });
            const created: StoredStandaloneGuard = {
              id: randomUUID(),
              label: pcLabel,
              login: pcLogin || parsed.accountName || labelHint || '',
              steamId: pcSid || built.steamId,
              note: '',
              guard: built,
              createdAt: Date.now() + i,
            };
            nextGuards.unshift(created);
            linked++;
            accept(created.id);
          }
          continue;
        }

        const accIdx = nextAccounts.findIndex((a) => a.id === item.targetAccountId);
        if (accIdx >= 0) {
          const acc = nextAccounts[accIdx]!;
          if (guardIdentityError(storedAccountSteamId(acc), parsed)) {
            rejectMismatch();
            continue;
          }
          const hadGuard = Boolean(acc.guard);
          const built = buildStoredGuardFromParsed(parsed, {
            existing: acc.guard,
            login: acc.login,
            steamId: acc.steamId,
          });
          nextAccounts[accIdx] = withGuardSteamId({
            ...acc,
            sharedSecret: built.sharedSecret,
            guard: built,
          }, built.steamId);
          if (hadGuard) replaced++;
          else linked++;
          accept(acc.id);
          continue;
        }
        const sgIdx = nextGuards.findIndex((g) => g.id === item.targetAccountId);
        if (sgIdx >= 0) {
          const sg = nextGuards[sgIdx]!;
          if (guardIdentityError(sg.steamId ?? sg.guard.steamId, parsed)) {
            rejectMismatch();
            continue;
          }
          const built = buildStoredGuardFromParsed(parsed, {
            existing: sg.guard,
            login: sg.login,
            steamId: sg.steamId,
          });
          nextGuards[sgIdx] = {
            ...sg,
            steamId: sg.steamId ?? built.steamId,
            login: sg.login || built.accountName || sg.label,
            guard: built,
          };
          replaced++;
          accept(sg.id);
          continue;
        }
        // A removed explicit target must never fall back to replacing a different account by login.
        reject((item.name ?? m('Запись ', 'Item ') + (i + 1)) + '. ' +
          m('Выбранная запись больше недоступна', 'The selected entry is no longer available'));
        continue;
      }

      const mode = item.mode ?? 'auto';

      if (mode !== 'standalone') {
        const matchedIdx = nextAccounts.findIndex((a) => {
          if (parsed.steamId && a.steamId === parsed.steamId) return true;
          if (parsed.accountName && a.login.toLowerCase() === parsed.accountName.toLowerCase()) {
            return true;
          }
          if (labelHint && /^\d{17}$/.test(labelHint) && a.steamId === labelHint) return true;
          return false;
        });

        if (matchedIdx >= 0) {
          const acc = nextAccounts[matchedIdx]!;
          if (guardIdentityError(storedAccountSteamId(acc), parsed)) {
            rejectMismatch();
            continue;
          }
          const sameSecret = acc.guard?.sharedSecret === parsed.sharedSecret;
          if (!acc.guard || mode === 'replace' || sameSecret) {
            const built = buildStoredGuardFromParsed(parsed, {
              existing: acc.guard,
              login: acc.login,
              steamId: acc.steamId,
            });
            nextAccounts[matchedIdx] = withGuardSteamId({
              ...acc,
              sharedSecret: built.sharedSecret,
              guard: built,
            }, built.steamId);
            if (acc.guard) replaced++;
            else linked++;
            accept(acc.id);
          } else {
            reject(
              m(
                `${acc.label}: уже привязан другой maFile (выберите замену)`,
                `${acc.label}: another maFile is already linked (choose replace)`,
              ),
            );
          }
          continue;
        }
      }

      // Check existing standalone entry match
      const existingSgIdx = nextGuards.findIndex((g) => {
        if (g.guard.sharedSecret === parsed.sharedSecret) return true;
        if (parsed.steamId && (g.steamId === parsed.steamId || g.guard.steamId === parsed.steamId)) {
          return true;
        }
        if (parsed.accountName && g.login.toLowerCase() === parsed.accountName.toLowerCase()) {
          return true;
        }
        return false;
      });

      if (existingSgIdx >= 0) {
        const sg = nextGuards[existingSgIdx]!;
        if (guardIdentityError(sg.steamId ?? sg.guard.steamId, parsed)) {
          rejectMismatch();
          continue;
        }
        const sameSecret = sg.guard.sharedSecret === parsed.sharedSecret;
        if (mode === 'replace' || sameSecret) {
          const built = buildStoredGuardFromParsed(parsed, {
            existing: sg.guard,
            login: sg.login,
            steamId: sg.steamId,
          });
          nextGuards[existingSgIdx] = {
            ...sg,
            steamId: built.steamId ?? sg.steamId,
            guard: built,
          };
          replaced++;
          accept(sg.id);
        } else {
          reject(
            m(
              `${sg.label}: standalone maFile уже существует (выберите замену)`,
              `${sg.label}: standalone maFile already exists (choose replace)`,
            ),
          );
        }
        continue;
      }

      const fallbackName = parsed.accountName || labelHint || parsed.steamId || `guard_${i + 1}`;
      const built = buildStoredGuardFromParsed(parsed, {
        login: parsed.accountName || labelHint || '',
        steamId: parsed.steamId,
      });
      const created: StoredStandaloneGuard = {
        id: randomUUID(),
        label: fallbackName,
        login: parsed.accountName || labelHint || '',
        steamId: built.steamId,
        note: '',
        guard: built,
        createdAt: Date.now() + i,
      };
      nextGuards.unshift(created);
      addedStandalone++;
      accept(created.id);
    }

    if (linked > 0 || addedStandalone > 0 || replaced > 0) {
      await saveRecordChanges(data, { accounts: nextAccounts, guards: nextGuards });
    }

    return {
      linked,
      addedStandalone,
      replaced,
      skipped,
      errors: errors.slice(0, 8),
      entryIds,
      mafileResults,
    };
  },
);

export const saveGuardForEntry = withVaultWrite(
  async (
    entryId: string,
    guard: StoredGuardData | null,
    steamId?: string | null,
    meta?: { label?: string; login?: string; expected?: GuardTarget; confirmedPcSteamId?: string },
  ): Promise<string> => {
    const pcSteamId = entryId.startsWith('pc:') ? entryId.slice(3) : null;
    const issuedSteamId = steamId ?? guard?.steamId ?? null;
    if (steamIdMismatch(steamId, guard?.steamId) || steamIdMismatch(pcSteamId, issuedSteamId)) {
      throw new Error(steamIdMismatchMessage());
    }
    const data = await loadData();
    const accIdx = data.accounts.findIndex((a) => a.id === entryId);
    if (accIdx >= 0) {
      const acc = data.accounts[accIdx]!;
      if (steamIdMismatch(storedAccountSteamId(acc), issuedSteamId ?? meta?.expected?.steamId) ||
          (meta?.expected?.source === 'account' &&
            acc.login.toLowerCase() !== meta.expected.login.toLowerCase()) ||
          (meta?.expected && (acc.guard?.sharedSecret ?? null) !==
            (meta.expected.guard?.sharedSecret ?? null))) {
        throw new Error(steamIdMismatchMessage());
      }
      const nextAccounts = [...data.accounts];
      const updated = {
        ...acc,
        sharedSecret: guard?.sharedSecret ?? null,
        guard,
      };
      if (steamId != null) {
        nextAccounts[accIdx] = withVerifiedSteamId(updated, steamId);
      } else {
        nextAccounts[accIdx] = guard ? withGuardSteamId(updated, guard.steamId) : withoutGuardSteamId(updated);
      }
      await saveRecordChanges(data, { accounts: nextAccounts });
      return entryId;
    }
    const guards = data.guards ?? [];
    const sgIdx = guards.findIndex((g) => g.id === entryId);
    if (sgIdx >= 0) {
      const sg = guards[sgIdx]!;
      if (steamIdMismatch(sg.steamId ?? sg.guard.steamId, steamId ?? guard?.steamId) ||
          (meta?.expected && sg.guard.sharedSecret !== meta.expected.guard?.sharedSecret)) {
        throw new Error(steamIdMismatchMessage());
      }
      if (!guard) {
        const confirmedPcSteamId = steamIdFromPinKey(resolvePinKey(sg)) === meta?.confirmedPcSteamId
          ? meta?.confirmedPcSteamId : undefined;
        await saveRecordChanges(data, { guards: guards.filter((g) => g.id !== entryId) }, undefined, confirmedPcSteamId);
        return entryId;
      }
      const nextGuards = [...guards];
      nextGuards[sgIdx] = {
        ...sg,
        steamId: steamId ?? guard.steamId ?? sg.steamId,
        guard,
      };
      await saveRecordChanges(data, { guards: nextGuards });
      return entryId;
    }
    // Preserve remote credentials even if the original entry was deleted.
    if (guard) {
      const standaloneSteamId = issuedSteamId ?? pcSteamId;
      const standaloneLogin = (meta?.login ?? guard.accountName ?? '').trim();
      const standaloneLabel = (meta?.label ?? '').trim() || standaloneLogin || standaloneSteamId || 'Steam Guard';
      const existingIdx = guards.findIndex(
        (g) => standaloneSteamId !== null && (g.steamId ?? g.guard.steamId) === standaloneSteamId,
      );
      if (existingIdx >= 0) {
        const sg = guards[existingIdx]!;
        const nextGuards = [...guards];
        nextGuards[existingIdx] = {
          ...sg,
          steamId: standaloneSteamId,
          login: standaloneLogin || sg.login,
          guard,
        };
        await saveRecordChanges(data, { guards: nextGuards });
        return sg.id;
      }
      const created: StoredStandaloneGuard = {
        id: randomUUID(),
        label: standaloneLabel,
        login: standaloneLogin,
        steamId: standaloneSteamId,
        note: '',
        guard,
        createdAt: Date.now(),
      };
      await saveData({ ...data, guards: [created, ...guards] });
      return created.id;
    }
    return entryId;
  },
);

export const saveMobileRefreshToken = withVaultWrite(
  async (entryId: string, token: string | null, opts?: {
    canWrite?: () => boolean;
    expectedTarget?: GuardTarget;
    expectedToken?: string;
  }): Promise<boolean> => {
    const data = await loadData();
    const account = data.accounts.find((a) => a.id === entryId);
    const guards = data.guards ?? [];
    const standalone = guards.find((g) => g.id === entryId);
    const guard = account?.guard ?? standalone?.guard;
    if (!guard || (opts?.canWrite && !opts.canWrite())) return false;
    if (opts?.expectedToken !== undefined && guard.mobileRefreshToken !== opts.expectedToken) return false;
    const steamId = account ? storedAccountSteamId(account) : standalone?.steamId ?? guard.steamId;
    if (token && (
      steamIdMismatch(steamId, inspectSteamJwt(token)?.steamId) ||
      (opts?.expectedTarget && opts.expectedTarget.login.toLowerCase() !==
        (account?.login ?? standalone?.login)?.toLowerCase())
    )) {
      throw new Error(steamIdMismatchMessage());
    }
    const updated = { ...guard, mobileRefreshToken: token };
    const next = account
      ? { ...data, accounts: data.accounts.map((a) => a === account ? { ...a, guard: updated } : a) }
      : { ...data, guards: guards.map((g) => g === standalone ? { ...g, guard: updated } : g) };
    reconcileAccountPreferences(data, next);
    return saveData(next, opts?.canWrite ? { canWrite: opts.canWrite, previous: data } : undefined);
  },
);

export const updateStandaloneGuardMeta = withVaultWrite(
  async (
    id: string,
    patch: { label?: string; note?: string },
  ): Promise<GuardEntryView | null> => {
    const data = await loadData();
    const guards = data.guards ?? [];
    const idx = guards.findIndex((g) => g.id === id);
    if (idx < 0) return null;
    const current = guards[idx]!;
    const updated: StoredStandaloneGuard = {
      ...current,
      label: patch.label !== undefined ? patch.label.trim() || current.login || current.label : current.label,
      note: patch.note !== undefined ? patch.note.trim() : current.note,
    };
    const nextGuards = [...guards];
    nextGuards[idx] = updated;
    await saveData({ ...data, guards: nextGuards });
    return toGuardEntryViewFromStandalone(updated, data.pins);
  },
);

export const promoteStandaloneGuard = withVaultWrite(
  async (
    standaloneId: string,
    input: { login: string; secret: string; label?: string; note?: string },
  ): Promise<{ ok: true; account: SteamAccountView } | { ok: false; error: string }> => {
    const data = await loadData();
    const guards = data.guards ?? [];
    const sg = guards.find((g) => g.id === standaloneId);
    if (!sg) {
      return {
        ok: false,
        error: m('Запись Guard не найдена', 'Guard entry not found'),
      };
    }

    let rawLogin = (input.login ?? '').trim() || sg.login;
    const rawSecret = (input.secret ?? '').trim();
    const parsedFromSecret = parseSteamTokenInput(rawSecret);
    const parsedFromLogin = !parsedFromSecret ? parseSteamTokenInput(rawLogin) : null;

    let secret = rawSecret;
    let authKind: 'token' | 'password' = 'password';
    let steamId: string | null = sg.steamId ?? sg.guard.steamId;

    if (parsedFromSecret) {
      secret = parsedFromSecret.token;
      authKind = 'token';
      steamId = parsedFromSecret.steamId;
      if (!rawLogin && parsedFromSecret.login) rawLogin = parsedFromSecret.login;
    } else if (parsedFromLogin) {
      secret = parsedFromLogin.token;
      authKind = 'token';
      steamId = parsedFromLogin.steamId;
      rawLogin = parsedFromLogin.login ?? sg.login;
    }

    if (storedGuardIdentityError(steamId, sg)) {
      return { ok: false, error: steamIdMismatchMessage() };
    }

    if (!rawLogin) {
      return { ok: false, error: m('Укажите логин Steam', 'Enter a Steam login') };
    }
    if (!secret) {
      return { ok: false, error: m('Укажите токен или пароль', 'Enter a token or password') };
    }
    if (authKind === 'token' && !steamId) {
      return {
        ok: false,
        error: m(
          'Токен не содержит SteamID64 — проверьте формат JWT',
          'Token does not contain SteamID64 — check JWT format',
        ),
      };
    }

    const created: StoredSteamAccount = {
      id: randomUUID(),
      label: (input.label ?? '').trim() || sg.label || rawLogin,
      login: rawLogin,
      steamId,
      authKind,
      secret,
      sharedSecret: sg.guard.sharedSecret,
      ...(authKind === 'password' && steamId ? { steamIdFromGuard: true } : {}),
      guard: {
        ...sg.guard,
        accountName: sg.guard.accountName ?? rawLogin,
        steamId: sg.guard.steamId ?? steamId,
      },
      note: (input.note ?? sg.note).trim(),
      createdAt: Date.now(),
      lastLoginAt: null,
    };

    const next = await saveRecordChanges(data, {
      accounts: [created, ...data.accounts],
      guards: guards.filter((g) => g.id !== standaloneId),
    }, [[sg, created]]);
    return { ok: true, account: toAccountView(created, next.pins, new Set(next.workshopExclusions)) };
  },
);

export const deleteAccount = withVaultWrite(
  async (id: string, opts?: { keepGuard?: boolean; onPc?: boolean; expectedPcSteamId?: string }): Promise<void> => {
    const data = await loadData();
    const target = data.accounts.find((a) => a.id === id);
    if (!target) return;
    const nextGuards = [...(data.guards ?? [])];
    let preserved: StoredStandaloneGuard | null = null;
    if (opts?.keepGuard && target.guard) {
      preserved = {
        id: randomUUID(),
        label: target.label || target.login,
        login: target.login,
        steamId: target.steamId ?? target.guard.steamId,
        note: target.note,
        guard: target.guard,
        createdAt: Date.now(),
      };
      nextGuards.unshift(preserved);
    }
    const steamId = steamIdFromPinKey(resolvePinKey(target));
    const confirmedPcSteamId = opts?.onPc && steamId &&
      (opts.expectedPcSteamId === undefined || opts.expectedPcSteamId === steamId) ? steamId : undefined;
    await saveRecordChanges(data, {
      accounts: data.accounts.filter((a) => a.id !== id),
      guards: nextGuards,
    }, [[target, preserved]], confirmedPcSteamId);
  },
);

export const markLastLogin = withVaultWrite(async (signedIn: StoredSteamAccount, steamId: string): Promise<void> => {
  const data = await loadData();
  const current = data.accounts.find((account) => account.id === signedIn.id);
  if (!isLoginSnapshotCurrent(signedIn, current, steamId)) return;
  const next = data.accounts.map((account) =>
    account.id === current.id ? withVerifiedSteamId({ ...account, lastLoginAt: Date.now() }, steamId) : account,
  );
  try {
    await saveRecordChanges(data, { accounts: next });
  } catch (error) {
    const key = resolvePinKey(current);
    if (key.startsWith('vault:') && data.workshopExclusions?.includes(key)) pendingWorkshopIds.set(key, steamId);
    throw error;
  }
});

const preserveCheckNickname = (result: AccountCheckResult, previous?: AccountCheckResult | null) =>
  result.status !== 'ok' && result.nickname === null && previous?.nickname != null
    ? { ...result, nickname: previous.nickname }
    : result;

export const saveAccountCheck = withVaultWrite(
  async (checked: StoredSteamAccount, result: AccountCheckResult) => {
    const data = await loadData();
    const current = data.accounts.find((account) => account.id === checked.id);
    if (
      !current ||
      current.login.toLowerCase() !== checked.login.toLowerCase() ||
      current.secret !== checked.secret ||
      current.sharedSecret !== checked.sharedSecret
    ) {
      return null;
    }
    const saved = preserveCheckNickname(result, current.lastCheck);
    if (saved.steamId && accountSteamIdMismatch(current, saved.steamId)) return null;
    const updated = { ...current, lastCheck: saved };
    const verified = saved.status === 'ok' && saved.steamId != null
      ? withVerifiedSteamId(updated, saved.steamId)
      : updated;
    const next = data.accounts.map((account) => account.id === current.id ? verified : account);
    const committed = await saveRecordChanges(data, { accounts: next });
    const pinKey = resolvePinKey(verified);
    return {
      result: saved,
      vaultAccount: {
        ...accountPreferences(pinKey, committed.pins, new Set(committed.workshopExclusions)),
        steamId: verified.steamId,
        pinKeyChanged: pinKey !== resolvePinKey(current),
      },
    };
  },
);

export const getAllStoredAccounts = async (): Promise<StoredSteamAccount[]> => {
  const data = await loadData();
  return [...data.accounts];
};

export const getPcChecks = async (): Promise<Record<string, AccountCheckResult>> => {
  const data = await loadData();
  return { ...(data.pcChecks ?? {}) };
};

export const savePcCheck = withVaultWrite(
  async (steamId: string, result: AccountCheckResult): Promise<AccountCheckResult> => {
    const data = await loadData();
    const saved = preserveCheckNickname(result, data.pcChecks?.[steamId]);
    await saveData({
      ...data,
      pcChecks: { ...data.pcChecks, [steamId]: saved },
    });
    return saved;
  },
);

export const clearPcAccountMetadata = withVaultWrite(async (steamId: string): Promise<void> => {
  const data = await loadData();
  const key = pcPinKey(steamId);
  const pin = getPin(data.pins, key);
  if (!pin?.retainForPc && !Object.hasOwn(data.pcChecks ?? {}, steamId)) return;
  const pcChecks = { ...data.pcChecks };
  delete pcChecks[steamId];
  const pins = copyPins(data.pins);
  if (pin) putPin(pins, key, { ...pin, retainForPc: false });
  retireSteamPin(pins, data, steamId);
  await saveData({ ...data, pcChecks, pins });
});

export const getSettings = async (): Promise<AppSettings> => {
  const data = await loadData();
  return data.settings;
};

export const getLoginSettings = withVaultWrite(async () => {
  let data = await loadData();
  if (pendingWorkshopIds.size) {
    const accounts = data.accounts.map((account) => {
      const steamId = pendingWorkshopIds.get(resolvePinKey(account));
      return steamId && !accountSteamIdMismatch(account, steamId) ? withVerifiedSteamId(account, steamId) : account;
    });
    // Retry on the next sign-in. If the disk is still unavailable, protect both rows in memory.
    data = await saveRecordChanges(data, { accounts }).catch(() => data);
  }
  return { ...data.settings, workshopExclusions: workshopKeys(data) };
});

export const updateSettings = withVaultWrite(
  async (patch: Partial<AppSettings>): Promise<AppSettings> => {
    if (Object.hasOwn(patch, 'steamInvisible') && typeof patch.steamInvisible !== 'boolean') {
      throw new Error(m(
        'Настройка «Невидимка» должна иметь логическое значение',
        'The Invisible setting must be a boolean',
      ));
    }
    if (Object.hasOwn(patch, 'unsubscribeWorkshopOnLogin') && typeof patch.unsubscribeWorkshopOnLogin !== 'boolean') {
      throw new Error(m(
        'Настройка отписки от Мастерской должна иметь логическое значение',
        'The Workshop setting must be a boolean',
      ));
    }
    const data = await loadData();
    const currentPaths = Array.isArray(data.settings.steamPaths) ? data.settings.steamPaths : [];
    let steamPaths = patch.steamPaths !== undefined ? [...patch.steamPaths] : [...currentPaths];
    let steamPath = patch.steamPath !== undefined ? patch.steamPath : data.settings.steamPath;

    if (steamPath) {
      steamPath = normalizeSteamDir(steamPath);
      if (!steamPaths.some((p) => samePath(p, steamPath!))) {
        steamPaths = [steamPath, ...steamPaths];
      }
    }

    const nextLang = normalizeLanguage(patch.language) ?? data.settings.language;
    const next: AppSettings = {
      ...data.settings,
      ...patch,
      steamPath,
      steamPaths,
      language: nextLang,
    };
    await saveData({ ...data, settings: next });
    setMainLanguage(nextLang);
    return next;
  },
);

export const removeSavedSteamPath = withVaultWrite(async (dir: string): Promise<AppSettings> => {
  const data = await loadData();
  const currentPaths = Array.isArray(data.settings.steamPaths) ? data.settings.steamPaths : [];
  const nextPaths = currentPaths.filter((p) => !samePath(p, dir));
  const nextActive =
    data.settings.steamPath && samePath(data.settings.steamPath, dir)
      ? null
      : data.settings.steamPath;
  const next: AppSettings = {
    ...data.settings,
    steamPath: nextActive,
    steamPaths: nextPaths,
  };
  await saveData({ ...data, settings: next });
  return next;
});
