import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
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

const dataFilePath = () => join(app.getPath('userData'), 'steamdock-vault.dat');

const encodeVault = (data: PersistedData): Buffer => {
  const json = JSON.stringify(data);
  if (safeStorage.isEncryptionAvailable()) {
    const encrypted = safeStorage.encryptString(json);
    return Buffer.concat([Buffer.from('SDV1'), encrypted]);
  }
  return Buffer.concat([Buffer.from('SDJ1'), Buffer.from(json, 'utf8')]);
};

const decodeVault = (raw: Buffer): PersistedData | null => {
  if (raw.length < 4) return null;
  const magic = raw.subarray(0, 4).toString('ascii');
  const body = raw.subarray(4);
  try {
    let jsonStr: string;
    if (magic === 'SDV1') {
      jsonStr = safeStorage.decryptString(body);
    } else if (magic === 'SDJ1') {
      jsonStr = body.toString('utf8');
    } else {
      return null;
    }
    const parsed = JSON.parse(jsonStr) as Partial<PersistedData>;
    const defaults = makeDefaultSettings();
    const savedLang = normalizeLanguage(parsed.settings?.language);
    return {
      version: 1,
      settings: {
        ...defaults,
        ...(parsed.settings ?? {}),
        language: savedLang ?? defaults.language,
      },
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      pcChecks:
        parsed.pcChecks && typeof parsed.pcChecks === 'object' ? parsed.pcChecks : {},
    };
  } catch {
    return null;
  }
};

const loadData = async (): Promise<PersistedData> => {
  if (cache) return cache;
  try {
    const raw = await fs.readFile(dataFilePath());
    const decoded = decodeVault(raw);
    if (decoded) {
      // Auto-repair any previously saved Steam JWT token that was classified as a password.
      let migrated = false;
      decoded.accounts = decoded.accounts.map((acc) => {
        if (acc.authKind === 'password') {
          const parsed = parseSteamTokenInput(acc.secret);
          if (parsed?.steamId) {
            migrated = true;
            return {
              ...acc,
              authKind: 'token' as const,
              secret: parsed.token,
              steamId: parsed.steamId,
              login: acc.login || parsed.login || acc.login,
            };
          }
        }
        return acc;
      });
      cache = decoded;
      setMainLanguage(decoded.settings.language);
      if (migrated) {
        await saveData(decoded).catch(() => {});
      }
      return cache;
    }
  } catch {
    // First run
  }
  const defaults = makeDefaultSettings();
  setMainLanguage(defaults.language);
  cache = { version: 1, settings: defaults, accounts: [] };
  return cache;
};

const saveData = async (data: PersistedData): Promise<void> => {
  cache = data;
  const target = dataFilePath();
  const tmp = `${target}.tmp`;
  await fs.writeFile(tmp, encodeVault(data));
  await fs.rename(tmp, target);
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

export const upsertAccount = async (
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
    if (authKind === 'password') steamId = existing?.steamId ?? null;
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

  let sharedSecret = existing?.sharedSecret ?? null;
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
};

export const bulkImportAccounts = async (text: string): Promise<BulkImportResult> => {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let added = 0;
  let skipped = 0;
  const errors: string[] = [];
  const data = await loadData();
  const nextAccounts = [...data.accounts];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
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

    const parts = line.split(/[:;|\t]/);
    const login = parts[0]?.trim() ?? '';
    const password = parts[1]?.trim() ?? '';
    const guardRaw = parts[2]?.trim() ?? '';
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
};

export const deleteAccount = async (id: string): Promise<void> => {
  const data = await loadData();
  await saveData({ ...data, accounts: data.accounts.filter((a) => a.id !== id) });
};

export const markLastLogin = async (id: string, steamId?: string): Promise<void> => {
  const data = await loadData();
  const next = data.accounts.map((a) =>
    a.id === id
      ? { ...a, lastLoginAt: Date.now(), steamId: steamId ?? a.steamId }
      : a,
  );
  await saveData({ ...data, accounts: next });
};

export const saveAccountCheck = async (
  id: string,
  result: AccountCheckResult,
): Promise<void> => {
  const data = await loadData();
  const next = data.accounts.map((a) =>
    a.id === id
      ? { ...a, steamId: result.steamId ?? a.steamId, lastCheck: result }
      : a,
  );
  await saveData({ ...data, accounts: next });
};

export const getAllStoredAccounts = async (): Promise<StoredSteamAccount[]> => {
  const data = await loadData();
  return [...data.accounts];
};

export const getPcChecks = async (): Promise<Record<string, AccountCheckResult>> => {
  const data = await loadData();
  return { ...(data.pcChecks ?? {}) };
};

export const savePcCheck = async (
  steamId: string,
  result: AccountCheckResult,
): Promise<void> => {
  const data = await loadData();
  await saveData({
    ...data,
    pcChecks: { ...(data.pcChecks ?? {}), [steamId]: result },
  });
};

export const deletePcCheck = async (steamId: string): Promise<void> => {
  const data = await loadData();
  if (!data.pcChecks || !(steamId in data.pcChecks)) return;
  const next = { ...data.pcChecks };
  delete next[steamId];
  await saveData({ ...data, pcChecks: next });
};

export const getSettings = async (): Promise<AppSettings> => {
  const data = await loadData();
  return data.settings;
};

export const updateSettings = async (patch: Partial<AppSettings>): Promise<AppSettings> => {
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
  setMainLanguage(nextLang);
  await saveData({ ...data, settings: next });
  return next;
};

export const removeSavedSteamPath = async (dir: string): Promise<AppSettings> => {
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
};
