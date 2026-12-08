import { m } from '../i18n';
import type { LoginResult } from '@shared/types';
import { launchSteam } from './control';
import type { SteamInstall } from './paths';
import { prepareAutoLoginUser } from './registry';
import { prepareVdfUndo } from './vdf';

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
  const undo: Array<() => Promise<void>> = [];
  try {
    signal.throwIfAborted();
    const [fileUndos, autoLogin] = await Promise.all([
      Promise.all(files.map(({ path }) => prepareVdfUndo(path))),
      prepareAutoLoginUser(install.layout, login),
    ]);
    for (const [i, file] of files.entries()) {
      signal.throwIfAborted();
      await file.write();
      undo.push(fileUndos[i]!);
    }
    for (const edit of autoLogin) {
      signal.throwIfAborted();
      await edit.write();
      undo.push(edit.undo);
    }
    signal.throwIfAborted();
    onLaunching();
    signal.throwIfAborted();
    // Steam can read the new configuration as soon as the OS creates the process.
    await launchSteam(install, 'steam://open/games');
    return { ok: true };
  } catch (err) {
    const failed: string[] = [];
    for (const rollback of undo.reverse()) {
      try {
        await rollback();
      } catch (rollbackErr) {
        failed.push(rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr));
      }
    }
    const detail = err instanceof Error ? err.message : String(err);
    if (failed.length > 0) {
      return {
        ok: false,
        error: m(
          'Переключение прервано. Не удалось восстановить часть настроек Steam: ',
          'Switch interrupted. Could not restore some Steam settings: ',
        ) + failed.join(', '),
      };
    }
    if (signal.aborted) return canceledLogin();
    return {
      ok: false,
      error: m('Не удалось переключить аккаунт Steam: ', 'Could not switch Steam account: ') + detail,
    };
  }
};
