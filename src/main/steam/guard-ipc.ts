import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import type {
  GuardCodesSnapshot,
  GuardEntryConfirmationsResult,
  GuardRefreshProgressEvent,
  MafileImportRequestItem,
  PickedMafileItem,
} from '@shared/types';
import { type BrowserWindow, dialog, ipcMain } from 'electron';
import { getMainLanguage, m } from '../i18n';
import {
  getAllGuardTargets,
  getSettings,
  importMafiles,
  listGuardEntries,
  promoteStandaloneGuard,
  saveGuardForEntry,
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
  finalizeAddAuthenticator,
  finishRemoveOrTransferChallenge,
  queryTwoFactorStatus,
  removeAuthenticatorByRevocationCode,
  sendAuthenticatorActivationEmail,
} from './guard-lifecycle';
import {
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
  getCachedTimeOffsetSec,
  getGuardEpochInfo,
  getTimeSyncInfo,
  previewGuardInput,
  syncSteamTimeOffset,
} from './mafile';

const MAX_MAFILE_BYTES = 512 * 1024;
const BULK_REFRESH_PAUSE_MS = 350;

export interface GuardIpcContext {
  getWindow: () => BrowserWindow | null;
  askGuardCode: (req: {
    accountId: string;
    login: string;
    kind: 'totp' | 'email';
  }) => Promise<string | null>;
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

export const registerGuardIpc = (ctx: GuardIpcContext): void => {
  let activeRefreshAbort: AbortController | null = null;
  let activeConnectAbort: AbortController | null = null;

  const sendRefreshProgress = (evt: GuardRefreshProgressEvent) => {
    const win = ctx.getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('guard:refresh-progress', evt);
    }
  };

  ipcMain.handle('guard:list', async () => {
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

  ipcMain.handle('guard:codes-snapshot', async (): Promise<GuardCodesSnapshot> => {
    const syncInfo = getTimeSyncInfo();
    // Kick off non-blocking initial time sync in background on first call.
    if (syncInfo.syncedAt === null) {
      void syncSteamTimeOffset(false);
    }
    const offsetSec = getCachedTimeOffsetSec();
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
      timeSyncedAt: getTimeSyncInfo().syncedAt,
    };
  });

  ipcMain.handle('guard:sync-time', () => syncSteamTimeOffset(true));

  ipcMain.handle('guard:preview', (_e, raw: string) => previewGuardInput(String(raw ?? '')));

  ipcMain.handle(
    'guard:pick-files',
    async (_e, opts?: { multi?: boolean }): Promise<{ canceled: boolean; files: PickedMafileItem[]; errors: string[] }> => {
      const win = ctx.getWindow();
      if (!win) return { canceled: true, files: [], errors: [] };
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
        const name = basename(filePath);
        try {
          const stat = await fs.stat(filePath);
          if (stat.size > MAX_MAFILE_BYTES) {
            errors.push(
              m(`${name}: файл слишком большой (> 512 КБ)`, `${name}: file too large (> 512 KB)`),
            );
            continue;
          }
          const content = await fs.readFile(filePath, 'utf8');
          files.push({ name, content, preview: previewGuardInput(content) });
        } catch (err) {
          errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return { canceled: false, files, errors };
    },
  );

  ipcMain.handle('guard:import', async (_e, items: MafileImportRequestItem[]) => {
    const safeItems = Array.isArray(items) ? items : [];
    const result = await importMafiles(safeItems);
    for (const id of result.entryIds) {
      invalidateGuardSession(id);
    }
    return result;
  });

  ipcMain.handle(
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

  ipcMain.handle(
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
      const used = new Set<string>();
      let count = 0;
      try {
        for (const t of targets) {
          if (!t.guard) continue;
          const base = sanitizeFilename(t.steamId || t.login || t.label);
          let candidate = `${base}.maFile`;
          let suffix = 2;
          while (used.has(candidate.toLowerCase())) {
            candidate = `${base}_${suffix++}.maFile`;
          }
          used.add(candidate.toLowerCase());
          const json = formatMafileJson(t.guard, {
            includeSession: Boolean(req?.includeSession),
            fallbackLogin: t.login,
            fallbackSteamId: t.steamId,
          });
          await fs.writeFile(join(dir, candidate), json, { encoding: 'utf8', mode: 0o600 });
          count++;
        }
        return { ok: true, count, dir };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    'guard:reveal-secret',
    async (
      _e,
      req: { entryId: string; field: 'revocationCode' | 'uri' },
    ): Promise<string | null> => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target?.guard) return null;
      return req.field === 'revocationCode'
        ? target.guard.revocationCode
        : target.guard.uri;
    },
  );

  ipcMain.handle(
    'guard:update-standalone',
    (_e, req: { id: string; label?: string; note?: string }) =>
      updateStandaloneGuardMeta(req.id, { label: req.label, note: req.note }),
  );

  ipcMain.handle(
    'guard:promote-standalone',
    async (
      _e,
      req: { id: string; login: string; secret: string; label?: string; note?: string },
    ) => {
      const res = await promoteStandaloneGuard(req.id, req);
      if (res.ok) invalidateGuardSession(req.id);
      return res;
    },
  );

  ipcMain.handle('guard:unlink-local', async (_e, entryId: string): Promise<void> => {
    invalidateGuardSession(entryId);
    await saveGuardForEntry(entryId, null);
  });

  ipcMain.handle(
    'guard:connect-session-password',
    async (_e, req: { entryId: string; login?: string; password: string }) => {
      activeConnectAbort?.abort();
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
          askGuardCode: (kind) => ctx.askGuardCode({ accountId: target.id, login, kind }),
          signal: controller.signal,
        });
      } finally {
        if (activeConnectAbort === controller) activeConnectAbort = null;
      }
    },
  );

  ipcMain.handle('guard:cancel-connect', () => {
    activeConnectAbort?.abort();
    activeConnectAbort = null;
  });

  ipcMain.handle(
    'guard:connect-session-token',
    (_e, req: { entryId: string; token: string }) =>
      connectMobileSessionWithToken(req.entryId, req.token),
  );

  ipcMain.handle('guard:disconnect-session', (_e, entryId: string) =>
    disconnectMobileSession(entryId),
  );

  ipcMain.handle('guard:fetch-confirmations', (_e, entryId: string) =>
    fetchEntryConfirmationsAndLogins(entryId),
  );

  ipcMain.handle(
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

  ipcMain.handle('guard:cancel-refresh', () => {
    activeRefreshAbort?.abort();
    activeRefreshAbort = null;
  });

  ipcMain.handle(
    'guard:confirmation-details',
    async (_e, req: { entryId: string; confirmationId: string }) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return fetchConfirmationDetails(target, req.confirmationId, getMainLanguage());
    },
  );

  ipcMain.handle(
    'guard:respond-confirmation',
    async (
      _e,
      req: { entryId: string; id: string; nonce: string; op: 'allow' | 'cancel' },
    ) => {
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

  ipcMain.handle(
    'guard:respond-confirmations-batch',
    async (
      _e,
      req: {
        entryId: string;
        items: Array<{ id: string; nonce: string }>;
        op: 'allow' | 'cancel';
      },
    ) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) {
        return { ok: false, processed: 0, error: m('Запись не найдена', 'Entry not found') };
      }
      return respondConfirmationsBatch(target, req.items, req.op, getMainLanguage());
    },
  );

  ipcMain.handle(
    'guard:inspect-qr',
    async (_e, req: { entryId: string; qrUrl: string }) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return inspectQrLogin(target, req.qrUrl);
    },
  );

  ipcMain.handle(
    'guard:respond-login-approval',
    async (
      _e,
      req: {
        entryId: string;
        clientId: string;
        version: number;
        approve: boolean;
        persist?: boolean;
      },
    ) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return respondLoginApproval(target, req);
    },
  );

  ipcMain.handle('guard:devices', async (_e, entryId: string) => {
    const target = await resolveGuardTarget(entryId);
    if (!target) {
      return {
        ok: false,
        error: { code: 'STEAM_ERROR' as const, message: m('Запись не найдена', 'Entry not found') },
      };
    }
    return listAuthorizedDevices(target);
  });

  ipcMain.handle(
    'guard:revoke-device',
    async (_e, req: { entryId: string; tokenId: string; action: 'logout' | 'permanent' }) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return revokeAuthorizedDevice(target, req.tokenId, req.action);
    },
  );

  ipcMain.handle('guard:status', async (_e, entryId: string) => {
    const target = await resolveGuardTarget(entryId);
    if (!target) {
      return {
        ok: false,
        error: { code: 'STEAM_ERROR' as const, message: m('Запись не найдена', 'Entry not found') },
      };
    }
    return queryTwoFactorStatus(target);
  });

  ipcMain.handle('guard:lifecycle-add-start', async (_e, entryId: string) => {
    const target = await resolveGuardTarget(entryId);
    if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
    return beginAddAuthenticator(target);
  });

  ipcMain.handle('guard:lifecycle-send-email', async (_e, entryId: string) => {
    const target = await resolveGuardTarget(entryId);
    if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
    return sendAuthenticatorActivationEmail(target);
  });

  ipcMain.handle(
    'guard:lifecycle-add-finalize',
    async (_e, req: { entryId: string; activationCode: string; validateSmsCode?: boolean }) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return finalizeAddAuthenticator(target, req.activationCode, {
        validateSmsCode: req.validateSmsCode,
      });
    },
  );

  ipcMain.handle('guard:lifecycle-add-cancel-pending', async (_e, entryId: string) => {
    const target = await resolveGuardTarget(entryId);
    if (!target?.guard?.pendingFinalize) return;
    invalidateGuardSession(entryId);
    await saveGuardForEntry(entryId, null);
  });

  ipcMain.handle(
    'guard:lifecycle-remove-rcode',
    async (
      _e,
      req: {
        entryId: string;
        revocationCode: string;
        targetScheme: 'email' | 'none';
        removeAllCookies: boolean;
      },
    ) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return removeAuthenticatorByRevocationCode(target, req);
    },
  );

  ipcMain.handle('guard:lifecycle-challenge-start', async (_e, entryId: string) => {
    const target = await resolveGuardTarget(entryId);
    if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
    return beginRemoveOrTransferChallenge(target);
  });

  ipcMain.handle(
    'guard:lifecycle-challenge-continue',
    async (_e, req: { entryId: string; smsCode: string; generateNewToken: boolean }) => {
      const target = await resolveGuardTarget(req.entryId);
      if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
      return finishRemoveOrTransferChallenge(target, req);
    },
  );
};
