import { m } from '../i18n';
import { prepareVdfUndo } from './vdf';

export interface SteamEdit {
  write: () => Promise<void>;
  undo: () => Promise<void>;
}

export class SteamRollbackError extends AggregateError {
  constructor(errors: unknown[], cause: unknown) {
    const details = errors.map((err) => err instanceof Error ? err.message : String(err));
    super(errors, m(
      'Не удалось восстановить часть настроек Steam: ',
      'Could not restore some Steam settings: ',
    ) + details.join(', '), { cause });
  }
}

export const prepareVdfEdit = async (path: string, write: SteamEdit['write']): Promise<SteamEdit> =>
  ({ write, undo: await prepareVdfUndo(path) });

export const applySteamEdits = async (
  edits: SteamEdit[],
  finish?: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> => {
  const applied: SteamEdit[] = [];
  try {
    for (const edit of edits) {
      signal?.throwIfAborted();
      await edit.write();
      applied.push(edit);
    }
    signal?.throwIfAborted();
    await finish?.();
  } catch (err) {
    const failures: unknown[] = [];
    for (const edit of applied.reverse()) {
      try {
        await edit.undo();
      } catch (rollbackErr) {
        failures.push(rollbackErr);
      }
    }
    if (failures.length > 0) throw new SteamRollbackError(failures, err);
    throw err;
  }
};
