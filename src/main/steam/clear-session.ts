import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { m } from '../i18n';
import { shutdownSteam } from './control';
import { findSteamInstall } from './paths';
import { clearAutoLoginUser } from './registry';
import { writeVdfFile } from './vdf';
import { type VdfObject, getObj, parseVdf, writeVdfString } from './vdf-parse';

export interface ClearSteamSessionResult {
  ok: boolean;
  message?: string;
}

const rewriteVdf = async (path: string, mutate: (root: VdfObject) => boolean): Promise<void> => {
  let text: string;
  try {
    text = await fs.readFile(path, 'utf8');
  } catch {
    return;
  }
  const root = parseVdf(text);
  if (!mutate(root)) return;
  await writeVdfFile(path, writeVdfString(root));
};

const clearObject = (obj: VdfObject): boolean => {
  const keys = Object.keys(obj);
  if (keys.length === 0) return false;
  for (const key of keys) delete obj[key];
  return true;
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

  await rewriteVdf(join(layout.configDir, 'loginusers.vdf'), (root) => {
    const users = root.users;
    if (!users || typeof users !== 'object') return false;
    return clearObject(users);
  });

  await rewriteVdf(join(layout.configDir, 'config.vdf'), (root) => {
    const store = root.InstallConfigStore;
    if (!store || typeof store !== 'object') return false;
    const steam = getObj(getObj(getObj(store, 'Software'), 'Valve'), 'Steam');
    const accounts = steam.Accounts;
    if (!accounts || typeof accounts !== 'object') return false;
    return clearObject(accounts);
  });

  await rewriteVdf(layout.localVdfPath, (root) => {
    const store = root.MachineUserConfigStore;
    if (!store || typeof store !== 'object') return false;
    const steam = getObj(getObj(getObj(store, 'Software'), 'Valve'), 'Steam');
    const cache = steam.ConnectCache;
    if (!cache || typeof cache !== 'object') return false;
    return clearObject(cache);
  });

  await clearAutoLoginUser(layout);

  return { ok: true };
};
