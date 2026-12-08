import { join } from 'node:path';
import type { LoginProgressEvent, LoginResult } from '@shared/types';
import { computeConnectCacheHdr } from './connect-cache';
import { m } from '../i18n';
import { launchSteam, shutdownSteam } from './control';
import { userConfigDir } from './layout';
import { findSteamInstall, readActiveSteamUser } from './paths';
import { clearAutoLoginUser, setAutoLoginUser } from './registry';
import { steam64ToSteam32 } from './steamid';
import { mergeLoginUsersVdf, readExisting, writeLocalConfigVdf, writeVdfFile } from './vdf';
import { type VdfObject, getObj, writeVdfString } from './vdf-parse';

export interface ScannedPcAccount {
  steamId: string;
  login: string;
  personaName: string;
  mostRecent: boolean;
  rememberPassword: boolean;
  hasSavedSession: boolean;
  lastUsedAt: number | null;
}

const STEAMID64_RE = /^\d{17}$/;

const strField = (obj: VdfObject, key: string): string => {
  const direct = obj[key];
  if (typeof direct === 'string') return direct.trim();
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return v.trim();
  }
  return '';
};

const readConnectCacheKeys = async (localVdfPath: string): Promise<Set<string>> => {
  const keys = new Set<string>();
  try {
    const root = await readExisting(localVdfPath);
    if (!root) return keys;
    const store = root.MachineUserConfigStore;
    if (!store || typeof store !== 'object') return keys;
    const software = (store as VdfObject).Software;
    if (!software || typeof software !== 'object') return keys;
    const valve = (software as VdfObject).Valve;
    if (!valve || typeof valve !== 'object') return keys;
    const steam = (valve as VdfObject).Steam;
    if (!steam || typeof steam !== 'object') return keys;
    const cache = (steam as VdfObject).ConnectCache;
    if (!cache || typeof cache !== 'object') return keys;
    for (const [k, v] of Object.entries(cache as VdfObject)) {
      if (typeof v === 'string' && v.trim().length > 0) {
        keys.add(k.toLowerCase());
      }
    }
  } catch {
    // Missing or unreadable local.vdf is fine
  }
  return keys;
};

const cacheKeyCandidates = (login: string): string[] => {
  const base = computeConnectCacheHdr(login).toLowerCase();
  const hexPart = base.slice(0, -1);
  const padded = `${hexPart.padStart(8, '0')}1`;
  return base === padded ? [base] : [base, padded];
};

/** Scans Steam accounts remembered in `loginusers.vdf` (and `config.vdf`) on this PC. */
export const scanPcSteamAccounts = async (
  customSteamPath: string | null,
): Promise<ScannedPcAccount[]> => {
  const install = await findSteamInstall(customSteamPath);
  if (!install) return [];

  const { layout } = install;
  const [loginUsersRoot, configRoot, cacheKeys] = await Promise.all([
    readExisting(join(layout.configDir, 'loginusers.vdf')).catch(() => null),
    readExisting(join(layout.configDir, 'config.vdf')).catch(() => null),
    readConnectCacheKeys(layout.localVdfPath),
  ]);

  const bySteamId = new Map<string, ScannedPcAccount>();
  const hasSession = (login: string) =>
    cacheKeyCandidates(login).some((k) => cacheKeys.has(k));

  const usersNode = loginUsersRoot?.users;
  if (usersNode && typeof usersNode === 'object') {
    for (const [steamId, raw] of Object.entries(usersNode as VdfObject)) {
      if (!STEAMID64_RE.test(steamId) || !raw || typeof raw !== 'object') continue;
      const obj = raw as VdfObject;
      const login = strField(obj, 'AccountName');
      if (!login) continue;
      const personaName = strField(obj, 'PersonaName') || login;
      const mostRecent = strField(obj, 'MostRecent') === '1' || strField(obj, 'AutoLogin') === '1';
      const rememberPassword = strField(obj, 'RememberPassword') === '1';
      const tsNum = Number(strField(obj, 'Timestamp'));
      const lastUsedAt = Number.isFinite(tsNum) && tsNum > 0 ? tsNum * 1000 : null;

      bySteamId.set(steamId, {
        steamId,
        login,
        personaName,
        mostRecent,
        rememberPassword,
        hasSavedSession: hasSession(login),
        lastUsedAt,
      });
    }
  }

  // Include accounts that appear in config.vdf -> Accounts even if absent in loginusers.vdf
  try {
    const store = configRoot?.InstallConfigStore;
    const sw = store && typeof store === 'object' ? (store as VdfObject).Software : null;
    const valve = sw && typeof sw === 'object' ? (sw as VdfObject).Valve : null;
    const steam = valve && typeof valve === 'object' ? (valve as VdfObject).Steam : null;
    const accounts = steam && typeof steam === 'object' ? (steam as VdfObject).Accounts : null;
    if (accounts && typeof accounts === 'object') {
      for (const [login, raw] of Object.entries(accounts as VdfObject)) {
        if (!raw || typeof raw !== 'object') continue;
        const steamId = strField(raw as VdfObject, 'SteamID');
        if (!STEAMID64_RE.test(steamId) || bySteamId.has(steamId)) continue;
        bySteamId.set(steamId, {
          steamId,
          login,
          personaName: login,
          mostRecent: false,
          rememberPassword: false,
          hasSavedSession: hasSession(login),
          lastUsedAt: null,
        });
      }
    }
  } catch {
    // Ignore malformed config.vdf
  }

  return [...bySteamId.values()].sort((a, b) => {
    if (a.mostRecent !== b.mostRecent) return a.mostRecent ? -1 : 1;
    if (a.hasSavedSession !== b.hasSavedSession) return a.hasSavedSession ? -1 : 1;
    return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0);
  });
};

/** Switches Steam client directly to an account already stored on this PC. */
export const switchToPcSteamAccount = async (opts: {
  steamId: string;
  login: string;
  customSteamPath: string | null;
  invisible: boolean;
  onProgress: (evt: LoginProgressEvent) => void;
  signal: AbortSignal;
}): Promise<LoginResult> => {
  const { steamId, login, customSteamPath, invisible, onProgress, signal } = opts;
  const install = await findSteamInstall(customSteamPath);
  if (!install) {
    return {
      ok: false,
      error: m(
        'Steam не найден. Укажите папку со Steam в настройках.',
        'Steam not found. Select your Steam folder in Settings.',
      ),
    };
  }
  const { layout } = install;

  onProgress({ accountId: steamId, step: 'killing-steam' });
  const closed = await shutdownSteam(install, console, 15_000, signal);
  if (signal.aborted) return { ok: false, error: m('Вход отменён', 'Sign-in canceled') };
  if (!closed) {
    return {
      ok: false,
      error: m(
        'Не удалось закрыть Steam — нажмите Exit Steam вручную и повторите',
        'Failed to close Steam — click Exit Steam manually and try again',
      ),
    };
  }

  onProgress({ accountId: steamId, step: 'writing-vdf' });
  try {
    const steamId32 = steam64ToSteam32(steamId);
    await writeLocalConfigVdf(join(userConfigDir(layout, steamId32), 'localconfig.vdf'), invisible);
    await mergeLoginUsersVdf(join(layout.configDir, 'loginusers.vdf'), login, steamId, layout.flavor);
    await setAutoLoginUser(layout, login);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: m(`Ошибка переключения Steam: ${detail}`, `Failed to switch Steam: ${detail}`),
    };
  }

  onProgress({ accountId: steamId, step: 'launching-steam' });
  launchSteam(install, 'steam://open/games');
  onProgress({ accountId: steamId, step: 'done' });
  return { ok: true };
};

/** Removes a remembered account from Steam login files on this PC (keeps userdata configs). */
export const removePcSteamAccount = async (
  steamId: string,
  login: string,
  customSteamPath: string | null,
): Promise<{ ok: boolean; error?: string }> => {
  const install = await findSteamInstall(customSteamPath);
  if (!install) {
    return {
      ok: false,
      error: m('Steam не найден на компьютере', 'Steam installation not found on this PC'),
    };
  }
  const { layout } = install;

  if (!(await shutdownSteam(install))) {
    return {
      ok: false,
      error: m(
        'Не удалось закрыть Steam — нажмите Exit Steam вручную и повторите',
        'Failed to close Steam — click Exit Steam manually and try again',
      ),
    };
  }

  try {
    const loginUsersPath = join(layout.configDir, 'loginusers.vdf');
    const luRoot = await readExisting(loginUsersPath);
    if (luRoot?.users && typeof luRoot.users === 'object') {
      const users = luRoot.users as VdfObject;
      if (steamId in users) {
        delete users[steamId];
        await writeVdfFile(loginUsersPath, writeVdfString(luRoot));
      }
    }

    const configPath = join(layout.configDir, 'config.vdf');
    const cfgRoot = await readExisting(configPath);
    if (cfgRoot?.InstallConfigStore && typeof cfgRoot.InstallConfigStore === 'object') {
      const steam = getObj(
        getObj(getObj(cfgRoot.InstallConfigStore as VdfObject, 'Software'), 'Valve'),
        'Steam',
      );
      if (steam.Accounts && typeof steam.Accounts === 'object') {
        const accounts = steam.Accounts as VdfObject;
        let changed = false;
        for (const k of Object.keys(accounts)) {
          if (k.toLowerCase() === login.toLowerCase()) {
            delete accounts[k];
            changed = true;
          }
        }
        if (changed) await writeVdfFile(configPath, writeVdfString(cfgRoot));
      }
    }

    const localRoot = await readExisting(layout.localVdfPath);
    if (localRoot?.MachineUserConfigStore && typeof localRoot.MachineUserConfigStore === 'object') {
      const steam = getObj(
        getObj(getObj(localRoot.MachineUserConfigStore as VdfObject, 'Software'), 'Valve'),
        'Steam',
      );
      if (steam.ConnectCache && typeof steam.ConnectCache === 'object') {
        const cache = steam.ConnectCache as VdfObject;
        const targets = new Set(cacheKeyCandidates(login));
        let changed = false;
        for (const k of Object.keys(cache)) {
          if (targets.has(k.toLowerCase())) {
            delete cache[k];
            changed = true;
          }
        }
        if (changed) await writeVdfFile(layout.localVdfPath, writeVdfString(localRoot));
      }
    }

    const activeUser = await readActiveSteamUser();
    if (activeUser && activeUser.toLowerCase() === login.toLowerCase()) {
      await clearAutoLoginUser(layout);
    }
    return { ok: true };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: m(`Не удалось удалить аккаунт: ${detail}`, `Failed to remove account: ${detail}`),
    };
  }
};
