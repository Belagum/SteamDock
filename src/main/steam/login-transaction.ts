import { m } from '../i18n';
import type { LoginResult } from '@shared/types';
import { launchSteam } from './control';
import type { SteamInstall } from './paths';
import { prepareAutoLoginUser } from './registry';
import { applySteamEdits, prepareVdfEdit, SteamRollbackError } from './steam-edits';

type FileEdit = { path: string; write: () => Promise<void> };

export const canceledLogin = (): LoginResult =>
  ({ ok: false, error: m('Вход отменён', 'Sign-in canceled') });

export const commitSteamLogin = async (
  install: SteamInstall,
  login: string,
  files: FileEdit[],
  signal: AbortSignal,
  onLaunching: () => void,
): Promise<LoginResult> => {
  try {
    signal.throwIfAborted();
    const [fileEdits, autoLogin] = await Promise.all([
      Promise.all(files.map(({ path, write }) => prepareVdfEdit(path, write))),
      prepareAutoLoginUser(install.layout, login),
    ]);
    await applySteamEdits([...fileEdits, ...autoLogin], async () => {
      onLaunching();
      signal.throwIfAborted();
      await launchSteam(install, 'steam://open/games');
    }, signal);
    return { ok: true };
  } catch (err) {
    if (err instanceof SteamRollbackError) return { ok: false, error: err.message };
    if (signal.aborted) return canceledLogin();
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: m('Не удалось переключить аккаунт Steam: ', 'Could not switch Steam account: ') + detail,
    };
  }
};
