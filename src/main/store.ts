import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { detectLanguageFromLocale, normalizeLanguage } from '@shared/i18n';
import type {
  AccountCheckResult,
  AppLanguage,
  AppSettings,
  BulkImportResult,
  SteamAccountInput,
  SteamAccountView,
} from '@shared/types';
import { app, safeStorage } from 'electron';
import { m, setMainLanguage } from './i18n';
import type { StoredSteamAccount } from './steam/index';
import { normalizeSteamDir, samePath } from './steam/paths';
import { looksLikeSteamJwt, parseGuardSecret, parseSteamTokenInput } from './steam/token';

interface PersistedData {
  version: 1;
  settings: AppSettings;
  accounts: StoredSteamAccount[];
  pcChecks?: Record<string, AccountCheckResult>;
}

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
  minimizeToTray: false,
  language: detectSystemLanguage(),
});

let cache: PersistedData | null = null;
let loading: Promise<PersistedData> | null = null;
let pendingWrite = Promise.resolve();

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

const saveData = async (data: PersistedData): Promise<void> => {
  if (!encryptionAvailable()) {
    throw new Error(m(
      'Недоступно системное шифрование. Подключите системное хранилище ключей, чтобы сохранить изменения.',
      'System encryption is unavailable. Unlock or configure the system key store to save changes.',
    ));
  }
  let encrypted: Buffer;
  try {
    encrypted = safeStorage.encryptString(JSON.stringify(data));
  } catch (err) {
    throw new Error(m('Не удалось зашифровать хранилище SteamDock', 'Could not encrypt the SteamDock vault'), { cause: err });
  }
  const target = dataFilePath();
  const tmp = target + '.' + randomUUID() + '.tmp';
  await fs.mkdir(dirname(target), { recursive: true });
  try {
    await fs.writeFile(tmp, Buffer.concat([Buffer.from('SDV1'), encrypted]), { flag: 'wx', mode: 0o600 });
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
  cache = data;
};

const decodeVault = (raw: Buffer): { data: PersistedData; legacy: boolean } => {
  const magic = raw.subarray(0, 4).toString('ascii');
  if (magic !== 'SDV1' && magic !== 'SDJ1') throw new Error('Unrecognized vault format');
  const body = raw.subarray(4);
  const legacy = magic === 'SDJ1';
  const parsed = JSON.parse(legacy ? body.toString('utf8') : safeStorage.decryptString(body)) as PersistedData;
  if (parsed?.version !== 1 || !Array.isArray(parsed.accounts) ||
      !parsed.settings || typeof parsed.settings !== 'object' || Array.isArray(parsed.settings)) {
    throw new Error('Invalid vault structure');
  }

  const defaults = makeDefaultSettings();
  return {
    legacy,
    data: {
      ...parsed,
      settings: {
        ...defaults,
        ...parsed.settings,
        language: normalizeLanguage(parsed.settings.language) ?? defaults.language,
      },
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
      cache = { version: 1, settings: defaults, accounts: [] };
      return cache;
    }
    throw new Error(m(
      'Не удалось прочитать хранилище SteamDock. Проверьте доступ к файлу steamdock-vault.dat.',
      'Could not read the SteamDock vault. Check access to steamdock-vault.dat.',
    ), { cause: err });
  }

  let data: PersistedData;
  let legacy: boolean;
  try {
    ({ data, legacy } = decodeVault(raw));
    // Repair older entries that stored a Steam JWT as a password.
    data.accounts = data.accounts.map((acc) => {
      if (!acc || typeof acc.secret !== 'string') throw new Error('Invalid vault account');
      if (acc.authKind !== 'password') return acc;
      const parsed = parseSteamTokenInput(acc.secret);
      if (!parsed?.steamId) return acc;
      return {
        ...acc,
        authKind: 'token',
        secret: parsed.token,
        steamId: parsed.steamId,
        login: acc.login || parsed.login || '',
      };
    });
  } catch (err) {
    throw new Error(m(
      'Не удалось открыть хранилище SteamDock. Проверьте системное хранилище ключей или восстановите файл из копии.',
      'Could not open the SteamDock vault. Check the system key store or restore the vault from a backup.',
    ), { cause: err });
  }

  setMainLanguage(data.settings.language);
  if (legacy && encryptionAvailable()) {
    try {
      await saveData(data);
    } catch (err) {
      throw new Error(m(
        'Не удалось зашифровать прежнее хранилище SteamDock. Проверьте хранилище ключей и доступ к файлу.',
        'Could not encrypt the legacy SteamDock vault. Check the system key store and file permissions.',
      ), { cause: err });
    }
  }
  cache = data;
  return data;
};

const loadData = async (): Promise<PersistedData> => {
  if (cache) return cache;
  loading ??= readVault().finally(() => { loading = null; });
  return loading;
};

export const toAccountView = (a: StoredSteamAccount): SteamAccountView => ({
  id: a.id,
  label: a.label,
  login: a.login,
  steamId: a.steamId,
  authKind: a.authKind,
  hasGuard: a.sharedSecret !== null,
  note: a.note,
  createdAt: a.createdAt,
  lastLoginAt: a.lastLoginAt,
  lastCheck: a.lastCheck ?? null,
});

export const listAccounts = async (): Promise<SteamAccountView[]> => {
  const data = await loadData();
  return data.accounts.map(toAccountView);
};

export const getStoredAccount = async (id: string): Promise<StoredSteamAccount | null> => {
  const data = await loadData();
  return data.accounts.find((a) => a.id === id) ?? null;
};

export const upsertAccount = withVaultWrite(async (
  input: SteamAccountInput,
): Promise<{ ok: true; account: SteamAccountView } | { ok: false; error: string }> => {
  const data = await loadData();
  const existing = input.id ? data.accounts.find((a) => a.id === input.id) ?? null : null;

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
    authKind = looksLikeSteamJwt(rawSecret) ? 'token' : 'password';
    steamId = authKind === 'password' && existing?.authKind === 'password' ? existing.steamId : null;
  }

  if (!rawLogin) {
    return { ok: false, error: m('Укажите логин Steam', 'Enter a Steam login') };
  }
  const loginChanged = existing !== null && existing.login.toLowerCase() !== rawLogin.toLowerCase();
  if (loginChanged && !rawSecret && !parsedFromLogin) {
    return { ok: false, error: m('Укажите пароль или токен нового аккаунта', 'Enter a password or token for the new account') };
  }
  if (loginChanged && authKind === 'password') steamId = null;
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

  const identityChanged = loginChanged || Boolean(existing && existing.steamId !== steamId);
  let sharedSecret = identityChanged ? null : (existing?.sharedSecret ?? null);
  if (input.clearGuard) {
    sharedSecret = null;
  } else if (input.guard && input.guard.trim().length > 0) {
    const parsed = parseGuardSecret(input.guard);
    if (!parsed) {
      return {
        ok: false,
        error: m(
          'Некорректный Steam Guard (вставьте maFile JSON или shared_secret)',
          'Invalid Steam Guard (paste maFile JSON or shared_secret)',
        ),
      };
    }
    sharedSecret = parsed;
  }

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
      note,
      lastLoginAt: identityChanged ? null : existing.lastLoginAt,
      lastCheck: identityChanged || existing.secret !== secret || existing.sharedSecret !== sharedSecret ? null : existing.lastCheck,
    };
    const nextAccounts = data.accounts.map((a) => (a.id === existing.id ? updated : a));
    await saveData({ ...data, accounts: nextAccounts });
    return { ok: true, account: toAccountView(updated) };
  }

  const created: StoredSteamAccount = {
    id: randomUUID(),
    label,
    login: rawLogin,
    steamId,
    authKind,
    secret,
    sharedSecret,
    note,
    createdAt: Date.now(),
    lastLoginAt: null,
  };
  await saveData({ ...data, accounts: [created, ...data.accounts] });
  return { ok: true, account: toAccountView(created) };
});

export const bulkImportAccounts = withVaultWrite(async (text: string): Promise<BulkImportResult> => {
  const lines = text.split(/\r?\n/);

  let added = 0;
  let skipped = 0;
  const errors: string[] = [];
  const data = await loadData();
  const nextAccounts = [...data.accounts];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const parsedJwt = parseSteamTokenInput(line);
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
      nextAccounts.unshift({
        id: randomUUID(),
        label: parsedJwt.login,
        login: parsedJwt.login,
        steamId: parsedJwt.steamId,
        authKind: 'token',
        secret: parsedJwt.token,
        sharedSecret: null,
        note: '',
        createdAt: Date.now() + i,
        lastLoginAt: null,
      });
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
    const sharedSecret = guardRaw ? parseGuardSecret(guardRaw) : null;
    if (guardRaw && !sharedSecret) {
      skipped++;
      errors.push(m('Строка ' + (i + 1) + ': некорректный Steam Guard', 'Line ' + (i + 1) + ': invalid Steam Guard'));
      continue;
    }
    nextAccounts.unshift({
      id: randomUUID(),
      label: login,
      login,
      steamId: null,
      authKind: 'password',
      secret: password,
      sharedSecret,
      note: '',
      createdAt: Date.now() + i,
      lastLoginAt: null,
    });
    added++;
  }

  if (added > 0) {
    await saveData({ ...data, accounts: nextAccounts });
  }
  return { added, skipped, errors: errors.slice(0, 5) };
});

export const deleteAccount = withVaultWrite(async (id: string): Promise<void> => {
  const data = await loadData();
  await saveData({ ...data, accounts: data.accounts.filter((a) => a.id !== id) });
});

export const markLastLogin = withVaultWrite(async (id: string, steamId?: string): Promise<void> => {
  const data = await loadData();
  const next = data.accounts.map((a) =>
    a.id === id
      ? { ...a, lastLoginAt: Date.now(), steamId: steamId ?? a.steamId }
      : a,
  );
  await saveData({ ...data, accounts: next });
});

export const saveAccountCheck = withVaultWrite(async (
  checked: StoredSteamAccount,
  result: AccountCheckResult,
): Promise<boolean> => {
  const data = await loadData();
  const current = data.accounts.find((account) => account.id === checked.id);
  if (!current || current.login.toLowerCase() !== checked.login.toLowerCase() ||
      current.secret !== checked.secret || current.sharedSecret !== checked.sharedSecret) {
    return false;
  }
  const next = data.accounts.map((account) =>
    account.id === current.id
      ? { ...account, steamId: result.steamId ?? account.steamId, lastCheck: result }
      : account,
  );
  await saveData({ ...data, accounts: next });
  return true;
});

export const getAllStoredAccounts = async (): Promise<StoredSteamAccount[]> => {
  const data = await loadData();
  return [...data.accounts];
};

export const getPcChecks = async (): Promise<Record<string, AccountCheckResult>> => {
  const data = await loadData();
  return { ...(data.pcChecks ?? {}) };
};

export const savePcCheck = withVaultWrite(async (
  steamId: string,
  result: AccountCheckResult,
): Promise<void> => {
  const data = await loadData();
  await saveData({
    ...data,
    pcChecks: { ...(data.pcChecks ?? {}), [steamId]: result },
  });
});

export const deletePcCheck = withVaultWrite(async (steamId: string): Promise<void> => {
  const data = await loadData();
  if (!data.pcChecks || !(steamId in data.pcChecks)) return;
  const next = { ...data.pcChecks };
  delete next[steamId];
  await saveData({ ...data, pcChecks: next });
});

export const getSettings = async (): Promise<AppSettings> => {
  const data = await loadData();
  return data.settings;
};

export const updateSettings = withVaultWrite(async (patch: Partial<AppSettings>): Promise<AppSettings> => {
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
});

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
