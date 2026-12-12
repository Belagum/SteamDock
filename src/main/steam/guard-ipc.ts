import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import type {
  GuardCodesSnapshot,
  GuardEntryConfirmationsResult,
  GuardMafileExportResult,
  GuardRefreshProgressEvent,
  MafileImportRequestItem,
  PickedMafileItem,
} from '@shared/types';
import { type BrowserWindow, dialog } from 'electron';
import { resolvePinKey, steamIdFromPinKey } from '../account-pins';
import { getMainLanguage, m } from '../i18n';
import { mainWindowIpcHandler } from '../ipc';
import {
  getAllGuardTargets,
  getSettings,
  importMafiles,
  listGuardEntries,
  promoteStandaloneGuard,
  updateStandaloneGuardMeta,
} from '../store';
import {
  inspectQrLogin,
  listAuthorizedDevices,
  listPendingLoginApprovals,
  respondLoginApproval,
  revokeAuthorizedDevice,
} from './guard-auth-sessions';
import {
  fetchConfirmationDetails,
  fetchConfirmations,
  respondConfirmation,
  respondConfirmationsBatch,
} from './guard-confirmations';
import {
  beginAddAuthenticator,
  beginRemoveOrTransferChallenge,
  cancelPendingAuthenticator,
  finalizeAddAuthenticator,
  findGuardRecovery,
  finishRemoveOrTransferChallenge,
  getGuardRecovery,
  queryTwoFactorStatus,
  removeAuthenticatorByRevocationCode,
  retryGuardRecovery,
  sendAuthenticatorActivationEmail,
  unlinkGuardLocally,
} from './guard-lifecycle';
import {
  clearVolatileMobileToken,
  connectMobileSessionWithPassword,
  connectMobileSessionWithToken,
  disconnectMobileSession,
  invalidateGuardSession,
  matchScannedPcAccount,
  resolveGuardTarget,
} from './guard-session';
import { scanPcSteamAccounts } from './local-scanner';
import {
  formatMafileJson,
  generateSteamGuardCode,
  getGuardEpochInfo,
  getTimeSyncInfo,
  previewGuardInput,
  syncSteamTimeOffset,
} from './mafile';
import {
  invalidMafileInput, isMafileContent, isMafileSource, MAX_MAFILE_BYTES, resolveMafileItems, stagedMafiles, stagedMafileUnavailable,
} from './staged-mafiles';

const BULK_REFRESH_PAUSE_MS = 350;

const readMafile = async (path: string): Promise<string> => {
  const stat = await fs.stat(path);
  if (!stat.isFile()) throw new Error(m('Ожидался обычный файл', 'Expected a regular file'));
  const tooLarge = () => new Error(m('Файл слишком большой (> 512 КБ)', 'File is too large (> 512 KB)'));
  if (stat.size > MAX_MAFILE_BYTES) throw tooLarge();
  const file = await fs.open(path, 'r');
  try {
    const buffer = Buffer.alloc(MAX_MAFILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_MAFILE_BYTES) throw tooLarge();
    return buffer.toString('utf8', 0, length);
  } finally {
    await file.close();
  }
};

export interface GuardIpcContext {
  getWindow: () => BrowserWindow | null;
  askGuardCode: (req: {
    accountId: string;
    login: string;
    kind: 'totp' | 'email';
  }, operation: AbortSignal) => Promise<string | null>;
  dismissGuardPrompts: (operation: AbortSignal) => void;
  withPcPresence: <Result>(
    steamId: string,
    run: (confirmedPcSteamId?: string) => Promise<Result>,
  ) => Promise<Result>;
}

const sanitizeFilename = (raw: string): string => {
  const clean = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 80);
  return clean || 'steam_guard';
};

const sleepWithAbort = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

const fetchEntryConfirmationsAndLogins = async (
  entryId: string,
  signal?: AbortSignal,
): Promise<GuardEntryConfirmationsResult | null> => {
  const target = await resolveGuardTarget(entryId);
  if (!target) return null;

  const lang = getMainLanguage();
  const [confRes, loginRes] = await Promise.all([
    target.guard?.identitySecret
      ? fetchConfirmations(target, lang, signal)
      : Promise.resolve({
          ok: false as const,
          error: {
            code: target.guard ? ('NO_IDENTITY_SECRET' as const) : ('NO_GUARD' as const),
            message: target.guard
              ? m(
                  'В записи нет identity_secret — нужен полный .maFile для подтверждений',
                  'Missing identity_secret — attach a full .maFile for confirmations',
                )
              : m('Аутентификатор не привязан', 'Authenticator is not linked'),
          },
        }),
    target.guard?.sharedSecret
      ? listPendingLoginApprovals(target, signal)
      : Promise.resolve({
          ok: false as const,
          error: {
            code: 'NO_GUARD' as const,
            message: m('Аутентификатор не привязан', 'Authenticator is not linked'),
          },
        }),
  ]);

  return {
    entryId: target.id,
    entryLabel: target.label,
    confirmations: confRes.ok ? confRes.items : [],
    confirmationsError: confRes.ok ? null : confRes.error,
    loginApprovals: loginRes.ok ? loginRes.items : [],
    loginApprovalsError: loginRes.ok ? null : loginRes.error,
    fetchedAt: Date.now(),
  };
};

const invalidRequest = () => m('Некорректные параметры запроса', 'Invalid request arguments');
const isEntryId = (id: unknown): id is string => typeof id === 'string' && id.length > 0;
const isConfirmationKey = (item: unknown): item is { id: string; nonce: string } =>
  Boolean(item && typeof item === 'object' && 'id' in item && isEntryId(item.id) &&
    'nonce' in item && isEntryId(item.nonce));

export const registerGuardIpc = (ctx: GuardIpcContext): void => {
  const handle = mainWindowIpcHandler(ctx.getWindow);
  let initialTimeSync: Promise<void> | null = null;
  let connectGeneration = 0;
  let activeRefreshAbort: AbortController | null = null;
  let activeConnectAbort: AbortController | null = null;

  const cancelConnect = () => {
    connectGeneration++;
    const controller = activeConnectAbort;
    activeConnectAbort = null;
    if (controller) {
      controller.abort();
      ctx.dismissGuardPrompts(controller.signal);
    }
  };

  const sendRefreshProgress = (evt: GuardRefreshProgressEvent) => {
    const win = ctx.getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('guard:refresh-progress', evt);
    }
  };

  handle('guard:list', async () => {
    const [entries, settings] = await Promise.all([listGuardEntries(), getSettings()]);
    const scanned = await scanPcSteamAccounts(settings.steamPath).catch(() => []);
    if (scanned.length === 0) return entries;
    return entries.map((e) => {
      const pc = matchScannedPcAccount(scanned, { steamId: e.steamId, login: e.login });
      if (!pc) return e;
      return {
        ...e,
        steamId: e.steamId ?? pc.steamId,
        onPc: true,
        pcLogin: pc.login,
        pcSteamId: pc.steamId,
        hasPcSession: pc.hasSavedSession,
        capabilities: {
          ...e.capabilities,
          hasWebSession: e.capabilities.hasWebSession || pc.hasSavedSession,
        },
      };
    });
  });

  handle('guard:codes-snapshot', async (): Promise<GuardCodesSnapshot> => {
    const { offsetSec, syncedAt } = getTimeSyncInfo();
    if (syncedAt === null && !initialTimeSync) {
      initialTimeSync = syncSteamTimeOffset(false).then((result) => {
        const window = ctx.getWindow();
        if (result.ok && window && !window.isDestroyed()) {
          window.webContents.send('guard:time-synced', result);
        }
      }).finally(() => { initialTimeSync = null; });
    }
    const nowMs = Date.now();
    const { epochSlot, remainingSeconds } = getGuardEpochInfo(nowMs, offsetSec);
    const targets = await getAllGuardTargets();
    const codes: Record<string, string> = {};
    for (const t of targets) {
      if (!t.guard?.sharedSecret) continue;
      try {
        codes[t.id] = generateSteamGuardCode(t.guard.sharedSecret, nowMs, offsetSec);
      } catch {
        // Ignore corrupted secret entry
      }
    }
    return {
      codes,
      remainingSeconds,
      epochSlot,
      timeOffsetSec: offsetSec,
      timeSyncedAt: syncedAt,
    };
  });

  handle('guard:sync-time', () => syncSteamTimeOffset(true));

  handle('guard:preview', (_e, input: unknown) => {
    if (isMafileContent(input)) return previewGuardInput(input);
    if (!isMafileSource(input)) throw new Error(invalidMafileInput());
    if (input.stagedId !== undefined) {
      const preview = stagedMafiles.preview(input.stagedId);
      if (!preview) throw new Error(stagedMafileUnavailable());
      return preview;
    }
    return previewGuardInput(input.content);
  });

  handle('guard:discard-files', (_e, ids: string[]) => {
    if (!Array.isArray(ids)) return;
    for (const id of ids) if (typeof id === 'string') stagedMafiles.discard(id);
  });

  handle(
    'guard:pick-files',
    async (_e, opts?: { multi?: boolean; scope?: number }): Promise<{ canceled: boolean; files: PickedMafileItem[]; errors: string[] }> => {
      const win = ctx.getWindow();
      if (!win) return { canceled: true, files: [], errors: [] };
      const generation = stagedMafiles.generation;
      const scope = Number.isSafeInteger(opts?.scope) ? opts?.scope : undefined;
      const res = await dialog.showOpenDialog(win, {
        title: opts?.multi
          ? m('Выберите файлы .maFile', 'Select .maFile files')
          : m('Выберите файл .maFile', 'Select .maFile file'),
        properties: opts?.multi ? ['openFile', 'multiSelections'] : ['openFile'],
        filters: [
          { name: 'Steam Guard (.maFile, .json)', extensions: ['maFile', 'mafile', 'json', 'txt'] },
          { name: m('Все файлы', 'All files'), extensions: ['*'] },
        ],
      });
      if (res.canceled || res.filePaths.length === 0) {
        return { canceled: true, files: [], errors: [] };
      }

      const files: PickedMafileItem[] = [];
      const errors: string[] = [];
      for (const filePath of res.filePaths) {
        if (generation !== stagedMafiles.generation) return { canceled: true, files: [], errors: [] };
        const name = basename(filePath);
        try {
          const content = await readMafile(filePath);
          if (generation !== stagedMafiles.generation) return { canceled: true, files: [], errors: [] };
          files.push(stagedMafiles.stage(name, content, scope));
        } catch (err) {
          const message = err instanceof Error && !('code' in err)
            ? err.message : m('Не удалось прочитать файл', 'Could not read the file');
          errors.push(`${name}: ${message}`);
        }
      }
      return { canceled: false, files, errors };
    },
  );

  handle('guard:import', async (_e, items: MafileImportRequestItem[]) => {
    const batch = resolveMafileItems(items);
    if (!batch.ok) {
      return {
        linked: 0, addedStandalone: 0, replaced: 0, skipped: batch.errors.length,
        errors: batch.errors.slice(0, 8), entryIds: [], mafileResults: [],
      };
    }
    try {
      const result = await importMafiles(batch.items);
      batch.finish(result.mafileResults);
      for (const id of result.entryIds) {
        clearVolatileMobileToken(id);
        invalidateGuardSession(id);
      }
      return { ...result, mafileResults: batch.resultsForRequest(result.mafileResults) };
    } finally {
      batch.finish();
    }
  });

  handle(
    'guard:export-one',
    async (
      _e,
      req: { entryId: string; includeSession?: boolean },
    ): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> => {
      const win = ctx.getWindow();
      if (!win) return { ok: false, canceled: true };
      const target = await resolveGuardTarget(req.entryId);
      if (!target?.guard) {
        return { ok: false, error: m('Аутентификатор не найден', 'Authenticator not found') };
      }
      const base = sanitizeFilename(target.steamId || target.login || target.label);
      const saved = await dialog.showSaveDialog(win, {
        title: m('Экспорт .maFile', 'Export .maFile'),
        defaultPath: `${base}.maFile`,
        filters: [{ name: 'Steam Guard (.maFile)', extensions: ['maFile', 'json'] }],
      });
      if (saved.canceled || !saved.filePath) return { ok: false, canceled: true };

      try {
        const json = formatMafileJson(target.guard, {
          includeSession: Boolean(req.includeSession),
          fallbackLogin: target.login,
          fallbackSteamId: target.steamId,
        });
        await fs.writeFile(saved.filePath, json, { encoding: 'utf8', mode: 0o600 });
        return { ok: true, path: saved.filePath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  handle('guard:find-recovery', (_e, entryId: string) =>
    isEntryId(entryId) ? findGuardRecovery(entryId) : null);

  handle('guard:export-recovery', async (
    _e, recoveryToken: string,
  ): Promise<GuardMafileExportResult> => {
    const window = ctx.getWindow();
    if (!window) return { ok: false, canceled: true };
    const recovery = typeof recoveryToken === 'string' ? getGuardRecovery(recoveryToken) : undefined;
    if (!recovery) return { ok: false, error: m('Резервная запись не найдена', 'Recovery entry not found') };
    const { target, guard } = recovery;
    const base = sanitizeFilename(guard.steamId || target.login || target.label);
    const saved = await dialog.showSaveDialog(window, {
      title: m('Сохранить резервный maFile', 'Save recovery maFile'),
      defaultPath: base + '_recovery.maFile',
      filters: [{ name: 'Steam Guard (.maFile)', extensions: ['maFile'] }],
    });
    if (saved.canceled || !saved.filePath) return { ok: false, canceled: true };
    try {
      await fs.writeFile(saved.filePath, formatMafileJson(guard, { includeSession: false }), {
        encoding: 'utf8', mode: 0o600,
      });
      return { ok: true, path: saved.filePath };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handle('guard:retry-recovery-save', (_e, recoveryToken: string) => {
    if (typeof recoveryToken !== 'string') return { ok: false, error: invalidRequest() };
    return retryGuardRecovery(recoveryToken);
  });

  handle(
    'guard:export-all',
    async (
      _e,
      req?: { includeSession?: boolean },
    ): Promise<{ ok: boolean; canceled?: boolean; count?: number; dir?: string; error?: string }> => {
      const win = ctx.getWindow();
      if (!win) return { ok: false, canceled: true };
      const targets = await getAllGuardTargets();
      if (targets.length === 0) {
        return { ok: false, error: m('Нет аутентификаторов для экспорта', 'No authenticators to export') };
      }
      const picked = await dialog.showOpenDialog(win, {
        title: m('Выберите папку для экспорта .maFile', 'Select folder to export .maFile files'),
        properties: ['openDirectory', 'createDirectory'],
      });
      if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true };

      const dir = picked.filePaths[0];
      let count = 0;
      try {
        for (const t of targets) {
          if (!t.guard) continue;
          const base = sanitizeFilename(t.steamId || t.login || t.label);
          const json = formatMafileJson(t.guard, {
            includeSession: Boolean(req?.includeSession),
            fallbackLogin: t.login,
            fallbackSteamId: t.steamId,
          });
          for (let suffix = 1; ; suffix++) {
            const candidate = base + (suffix === 1 ? '' : '_' + suffix) + '.maFile';
            try {
              await fs.writeFile(join(dir, candidate), json, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
              break;
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
            }
          }
          count++;
        }
        return { ok: true, count, dir };
      } catch (err) {
        return { ok: false, count, dir, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  handle(
    'guard:reveal-secret',
    async (
      _e,
      req: { entryId: string; field: 'revocationCode' | 'uri' },
    ): Promise<string | null> => {
      if (!req || !isEntryId(req.entryId) ||
          (req.field !== 'revocationCode' && req.field !== 'uri')) return null;
      const target = await resolveGuardTarget(req.entryId);
      if (!target?.guard) return null;
      return req.field === 'revocationCode'
        ? target.guard.revocationCode
        : target.guard.uri;
    },
  );

  handle(
    'guard:update-standalone',
    (_e, req: { id: string; label?: string; note?: string }) =>
      updateStandaloneGuardMeta(req.id, { label: req.label, note: req.note }),
  );

  handle(
    'guard:promote-standalone',
    async (
      _e,
      req: { id: string; login: string; secret: string; label?: string; note?: string },
    ) => {
      const res = await promoteStandaloneGuard(req.id, req);
      if (res.ok) {
      clearVolatileMobileToken(req.id);
      invalidateGuardSession(req.id);
    }
      return res;
    },
  );

  handle('guard:unlink-local', async (_e, entryId: string): Promise<void> => {
    const target = await resolveGuardTarget(entryId);
    if (!target) return;
    const steamId = target.source === 'standalone' && steamIdFromPinKey(resolvePinKey(target.standalone));
    const result = steamId
      ? await ctx.withPcPresence(steamId, (confirmedPcSteamId) => unlinkGuardLocally(target, confirmedPcSteamId))
      : await unlinkGuardLocally(target);
    if (!result.ok) throw new Error(result.error);
  });

  handle(
    'guard:connect-session-password',
    async (_e, req: { entryId: string; login?: string; password: string }) => {
      if (!req || !isEntryId(req.entryId) || typeof req.password !== 'string' ||
          (req.login !== undefined && typeof req.login !== 'string')) {
        return { ok: false, error: invalidRequest() };
      }
      cancelConnect();
      const controller = new AbortController();
      activeConnectAbort = controller;
      try {
        const target = await resolveGuardTarget(req.entryId);
        if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
        const login = (req.login ?? '').trim() || target.login;
        return await connectMobileSessionWithPassword({
          entryId: req.entryId,
          login,
          password: req.password,
          askGuardCode: (kind) =>
            ctx.askGuardCode({ accountId: target.id, login, kind }, controller.signal),
          signal: controller.signal,
        });
      } finally {
        ctx.dismissGuardPrompts(controller.signal);
        if (activeConnectAbort === controller) activeConnectAbort = null;
      }
    },
  );

  handle('guard:cancel-connect', cancelConnect);

  handle(
    'guard:connect-session-token',
    (_e, req: { entryId: string; token: string }) => {
      if (!req || !isEntryId(req.entryId) || typeof req.token !== 'string') {
        return { ok: false, error: invalidRequest() };
      }
      cancelConnect();
      const generation = connectGeneration;
      return connectMobileSessionWithToken(req.entryId, req.token, () => connectGeneration === generation);
    },
  );

  handle('guard:disconnect-session', (_e, entryId: string) =>
    disconnectMobileSession(entryId),
  );

  handle('guard:fetch-confirmations', (_e, entryId: string) =>
    fetchEntryConfirmationsAndLogins(entryId),
  );

  handle(
    'guard:fetch-all-confirmations',
    async (): Promise<{
      results: GuardEntryConfirmationsResult[];
      canceled: boolean;
    }> => {
      activeRefreshAbort?.abort();
      const controller = new AbortController();
      activeRefreshAbort = controller;

      const [all, settings] = await Promise.all([getAllGuardTargets(), getSettings()]);
      const scanned = await scanPcSteamAccounts(settings.steamPath).catch(() => []);
      const eligible = all.filter((t) => {
        if (!t.guard || t.guard.pendingFinalize) return false;
        const pcMatch = matchScannedPcAccount(scanned, { steamId: t.steamId, login: t.login });
        const hasCred =
          Boolean(t.guard.mobileRefreshToken) ||
          (t.source === 'account' && Boolean(t.account.secret)) ||
          Boolean(pcMatch?.hasSavedSession);
        return hasCred && (Boolean(t.guard.identitySecret) || Boolean(t.guard.sharedSecret));
      });

      const results: GuardEntryConfirmationsResult[] = [];
      const total = eligible.length;

      try {
        for (let i = 0; i < eligible.length; i++) {
          if (controller.signal.aborted) break;
          const t = eligible[i]!;
          sendRefreshProgress({ entryId: t.id, completed: i, total });
          const res = await fetchEntryConfirmationsAndLogins(t.id, controller.signal);
          if (controller.signal.aborted) break;
          if (res) {
            results.push(res);
            sendRefreshProgress({ entryId: t.id, completed: i + 1, total, result: res });
          } else {
            sendRefreshProgress({ entryId: t.id, completed: i + 1, total });
          }
          if (i < eligible.length - 1 && !controller.signal.aborted) {
            await sleepWithAbort(BULK_REFRESH_PAUSE_MS, controller.signal);
          }
        }
        return { results, canceled: controller.signal.aborted };
      } finally {
        if (activeRefreshAbort === controller) activeRefreshAbort = null;
      }
    },
  );

  handle('guard:cancel-refresh', () => {
    activeRefreshAbort?.abort();
    activeRefreshAbort = null;
  });

  handle(
    'guard:confirmation-details',
    async (_e, req: { entryId: string; confirmationId: string }) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return fetchConfirmationDetails(target, req.confirmationId, getMainLanguage());
    },
  );

  handle(
    'guard:respond-confirmation',
    async (
      _e,
      req: { entryId: string; id: string; nonce: string; op: 'allow' | 'cancel' },
    ) => {
      if (!req || !isEntryId(req.entryId) || !isConfirmationKey(req) ||
          (req.op !== 'allow' && req.op !== 'cancel')) {
        return { ok: false, error: invalidRequest() };
      }
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return respondConfirmation(
        target,
        { id: req.id, nonce: req.nonce },
        req.op,
        getMainLanguage(),
      );
    },
  );

  handle(
    'guard:respond-confirmations-batch',
    async (
      _e,
      req: {
        entryId: string;
        items: Array<{ id: string; nonce: string }>;
        op: 'allow' | 'cancel';
      },
    ) => {
      if (!req || !isEntryId(req.entryId) || !Array.isArray(req.items) ||
          !req.items.every(isConfirmationKey) || (req.op !== 'allow' && req.op !== 'cancel')) {
        return { ok: false, processed: 0, error: invalidRequest() };
      }
      const target = await resolveGuardTarget(req.entryId);
      if (!target) {
        return { ok: false, processed: 0, error: m('Запись не найдена', 'Entry not found') };
      }
      return respondConfirmationsBatch(target, req.items, req.op, getMainLanguage());
    },
  );

  handle(
    'guard:inspect-qr',
    async (_e, req: { entryId: string; qrUrl: string }) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return inspectQrLogin(target, req.qrUrl);
    },
  );

  handle(
    'guard:respond-login-approval',
    async (
      _e,
      req: {
        entryId: string;
        clientId: string;
        version?: number;
        approve: boolean;
        persist?: boolean;
      },
    ) => {
      if (!req || !isEntryId(req.entryId)) return { ok: false, error: invalidRequest() };
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return respondLoginApproval(target, req);
    },
  );

  handle('guard:devices', async (_e, entryId: string) => {
    const target = await resolveGuardTarget(entryId);
    if (!target) {
      return {
        ok: false,
        error: { code: 'STEAM_ERROR' as const, message: m('Запись не найдена', 'Entry not found') },
      };
    }
    return listAuthorizedDevices(target);
  });

  handle(
    'guard:revoke-device',
    async (_e, req: { entryId: string; tokenId: string; action: 'logout' | 'permanent'; isCurrent?: boolean }) => {
      if (!req || !isEntryId(req.entryId) || (req.action !== 'logout' && req.action !== 'permanent') ||
          (req.isCurrent !== undefined && typeof req.isCurrent !== 'boolean')) {
        return { ok: false, error: invalidRequest() };
      }
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return revokeAuthorizedDevice(target, req.tokenId, req.action, undefined, req.isCurrent);
    },
  );

  handle('guard:status', async (_e, entryId: string) => {
    const target = await resolveGuardTarget(entryId);
    if (!target) {
      return {
        ok: false,
        error: { code: 'STEAM_ERROR' as const, message: m('Запись не найдена', 'Entry not found') },
      };
    }
    return queryTwoFactorStatus(target);
  });

  handle('guard:lifecycle-add-start', async (_e, entryId: string) => {
    const target = await resolveGuardTarget(entryId);
    if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
    return beginAddAuthenticator(target);
  });

  handle('guard:lifecycle-send-email', async (_e, entryId: string) => {
    const target = await resolveGuardTarget(entryId);
    if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
    return sendAuthenticatorActivationEmail(target);
  });

  handle(
    'guard:lifecycle-add-finalize',
    async (_e, req: { entryId: string; activationCode: string; validateSmsCode?: boolean }) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return finalizeAddAuthenticator(target, req.activationCode, {
        validateSmsCode: req.validateSmsCode,
      });
    },
  );

  handle('guard:lifecycle-add-cancel-pending', async (
    _e, req: string | { entryId: string; force?: boolean },
  ) => {
    const entryId = typeof req === 'string' ? req : req?.entryId;
    if (!isEntryId(entryId)) return { ok: false, reason: 'STATUS_UNKNOWN', error: invalidRequest() };
    const target = await resolveGuardTarget(entryId);
    return target ? cancelPendingAuthenticator(target, typeof req === 'object' && req.force === true) : { ok: true };
  });

  handle(
    'guard:lifecycle-remove-rcode',
    async (
      _e,
      req: {
        entryId: string;
        revocationCode?: string;
        useStoredRevocationCode?: boolean;
        targetScheme: 'email' | 'none';
        removeAllCookies: boolean;
      },
    ) => {
      if (!req || !isEntryId(req.entryId) ||
          (req.targetScheme !== 'email' && req.targetScheme !== 'none') ||
          typeof req.removeAllCookies !== 'boolean' ||
          (req.useStoredRevocationCode !== undefined && typeof req.useStoredRevocationCode !== 'boolean') ||
          (req.useStoredRevocationCode !== true && typeof req.revocationCode !== 'string')) {
        return { ok: false, error: invalidRequest() };
      }
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return removeAuthenticatorByRevocationCode(target, req);
    },
  );

  handle('guard:lifecycle-challenge-start', async (_e, entryId: string) => {
    const target = await resolveGuardTarget(entryId);
    if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
    return beginRemoveOrTransferChallenge(target);
  });

  handle(
    'guard:lifecycle-challenge-continue',
    async (_e, req: { entryId: string; smsCode: string; generateNewToken: boolean }) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return finishRemoveOrTransferChallenge(target, req);
    },
  );
};
