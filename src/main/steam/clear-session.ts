import { join } from 'node:path';
import { m } from '../i18n';
import { connectCacheKeys } from './connect-cache';
import { shutdownSteam } from './control';
import { findSteamInstall } from './paths';
import { prepareAutoLoginUser, readAutoLoginUser } from './registry';
import { applySteamEdits, prepareVdfEdit, type SteamEdit } from './steam-edits';
import { readExisting, writeVdfFile } from './vdf';
import { type VdfObject, findVdfKey, findVdfObject, writeVdfString } from './vdf-parse';

export interface ClearSteamSessionResult {
  ok: boolean;
  message?: string;
}

const field = (obj: VdfObject, name: string): string | null => {
  const key = findVdfKey(obj, name);
  const value = key === undefined ? undefined : obj[key];
  return typeof value === 'string' ? value.trim() : null;
};

const deleteKeys = (obj: VdfObject | null, keys: ReadonlySet<string>): boolean => {
  if (!obj) return false;
  let changed = false;
  for (const key of Object.keys(obj)) {
    if (keys.has(key.toLowerCase())) {
      delete obj[key];
      changed = true;
    }
  }
  return changed;
};

export const clearSteamSession = async (
  customSteamPath?: string | null,
): Promise<ClearSteamSessionResult> => {
  const install = await findSteamInstall(customSteamPath);
  if (!install) {
    return { ok: false, message: m('Steam не найден на компьютере', 'Steam installation not found on this PC') };
  }
  const { layout } = install;

  if (!(await shutdownSteam(install))) {
    return {
      ok: false,
      message: m(
        'Не удалось закрыть Steam — нажмите Exit Steam вручную и повторите',
        'Failed to close Steam — click Exit Steam manually and try again',
      ),
    };
  }

  try {
    const usersPath = join(layout.configDir, 'loginusers.vdf');
    const configPath = join(layout.configDir, 'config.vdf');
    const [usersDoc, configDoc, localDoc, autoLogin] = await Promise.all([
      readExisting(usersPath, true),
      readExisting(configPath, true),
      readExisting(layout.localVdfPath, true),
      readAutoLoginUser(layout),
    ]);
    const users = findVdfObject(usersDoc, 'users');
    const accounts = findVdfObject(configDoc, 'InstallConfigStore', 'Software', 'Valve', 'Steam', 'Accounts');
    const cache = findVdfObject(localDoc, 'MachineUserConfigStore', 'Software', 'Valve', 'Steam', 'ConnectCache');
    const userLogins = new Map<string, string>();
    for (const [id, user] of Object.entries(users ?? {})) {
      if (!/^\d{17}$/.test(id) || typeof user !== 'object') continue;
      const login = field(user, 'AccountName')?.toLowerCase();
      if (!login) continue;
      userLogins.set(id, login);
    }

    const login = autoLogin?.toLowerCase();
    if (!login) {
      return {
        ok: false,
        message: m('Не удалось определить текущий аккаунт Steam', 'Could not identify the current Steam account'),
      };
    }

    const cacheKeys = new Set(connectCacheKeys(login));
    const otherLogins = [...userLogins.values(), ...Object.keys(accounts ?? {}).map((key) => key.toLowerCase())];
    if (otherLogins.some((other) => other !== login && connectCacheKeys(other).some((key) => cacheKeys.has(key)))) {
      return {
        ok: false,
        message: m('У аккаунтов Steam совпали ключи кэша сессии', 'Steam accounts share the same session cache key'),
      };
    }

    const userIds = new Set([...userLogins].filter(([, name]) => name === login).map(([id]) => id));
    const files: Array<Promise<SteamEdit>> = [];
    if (localDoc && deleteKeys(cache, cacheKeys)) {
      files.push(prepareVdfEdit(layout.localVdfPath, () => writeVdfFile(layout.localVdfPath, writeVdfString(localDoc))));
    }
    if (configDoc && deleteKeys(accounts, new Set([login]))) {
      files.push(prepareVdfEdit(configPath, () => writeVdfFile(configPath, writeVdfString(configDoc))));
    }
    if (usersDoc && deleteKeys(users, userIds)) {
      files.push(prepareVdfEdit(usersPath, () => writeVdfFile(usersPath, writeVdfString(usersDoc))));
    }
    const [fileEdits, autoLoginEdits] = await Promise.all([
      Promise.all(files),
      prepareAutoLoginUser(layout, null),
    ]);
    await applySteamEdits([...fileEdits, ...autoLoginEdits], async () => {
      if ((await readAutoLoginUser(layout))?.toLowerCase() === login) {
        throw new Error(m('Сохранённый автологин остался включён', 'Saved auto-login is still enabled'));
      }
    });

    return { ok: true };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: m('Не удалось сбросить сессию Steam: ' + detail, 'Failed to clear Steam session: ' + detail),
    };
  }
};
