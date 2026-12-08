import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AccountCheckResult,
  AppSettings,
  BulkImportOptions,
  CheckProgressEvent,
  GuardCodeInfo,
  GuardPromptRequest,
  LoginProgressEvent,
  LoginResult,
  PcSteamAccountView,
  PickSteamDirResult,
  SteamAccountInput,
  SteamStatus,
} from '@shared/types';
import { BrowserWindow, app, clipboard, dialog, ipcMain } from 'electron';
import { m } from './i18n';
import { checkLocalPcSteamAccount, checkSteamAccount } from './steam/checker';
import { clearSteamSession } from './steam/clear-session';
import { registerGuardIpc } from './steam/guard-ipc';
import { invalidateGuardSession } from './steam/guard-session';
import { type StoredSteamAccount, loginSteamAccount } from './steam/index';
import {
  removePcSteamAccount,
  scanPcSteamAccounts,
  switchToPcSteamAccount,
} from './steam/local-scanner';
import {
  generateSteamGuardCode,
  getCachedTimeOffsetSec,
  getGuardEpochInfo,
} from './steam/mafile';
import {
  discoverSteamPaths,
  findSteamInstall,
  isValidSteamDir,
  normalizeSteamDir,
} from './steam/paths';
import { readAutoLoginUser } from './steam/registry';
import {
  bulkImportAccounts,
  deleteAccount,
  deletePcCheck,
  getAllStoredAccounts,
  getPcChecks,
  getSettings,
  getStoredAccount,
  listAccounts,
  markLastLogin,
  removeSavedSteamPath,
  saveAccountCheck,
  savePcCheck,
  updateSettings,
  upsertAccount,
} from './store';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

let mainWindow: BrowserWindow | null = null;
let activeLoginAbort: AbortController | null = null;
let activeCheckAbort: AbortController | null = null;
let pendingGuardResolve: ((code: string | null) => void) | null = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

app.setAppUserModelId('app.steamdock.desktop');

const createWindow = () => {
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 610,
    minWidth: 780,
    minHeight: 460,
    frame: false,
    backgroundColor: '#09090B',
    title: 'SteamDock',
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', true);
  });
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', false);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }
};

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

const matchVaultAccount = (
  accounts: StoredSteamAccount[],
  target: { steamId: string; login: string },
  allowUnverified = false,
): StoredSteamAccount | undefined => {
  const login = target.login.toLowerCase();
  const candidates = accounts.filter((account) => account.login.toLowerCase() === login);
  return candidates.find((account) => account.steamId === target.steamId) ??
    (allowUnverified ? candidates.find((account) => account.steamId === null) : undefined);
};

let steamChangeInProgress = false;
const busySteamMessage = () => m('Операция Steam уже выполняется', 'Another Steam operation is in progress');

const withSteamChange = async <Result>(busy: Result, run: () => Promise<Result>): Promise<Result> => {
  if (steamChangeInProgress) return busy;
  steamChangeInProgress = true;
  try {
    return await run();
  } finally {
    steamChangeInProgress = false;
  }
};

const registerIpc = () => {
  ipcMain.handle('window:minimize', () => mainWindow?.minimize());
  ipcMain.handle('window:toggle-maximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('window:close', () => mainWindow?.close());
  ipcMain.handle('window:is-maximized', () => mainWindow?.isMaximized() ?? false);

  ipcMain.handle('app:copy-text', (_e, text: string) => {
    clipboard.writeText(String(text ?? ''));
  });

  ipcMain.handle('accounts:list', () => listAccounts());
  ipcMain.handle('accounts:upsert', async (_e, input: SteamAccountInput) => {
    const res = await upsertAccount(input);
    if (res.ok) invalidateGuardSession(res.account.id);
    return res;
  });
  ipcMain.handle('accounts:bulk-import', (_e, text: string, opts?: BulkImportOptions) =>
    bulkImportAccounts(text, opts),
  );
  ipcMain.handle('accounts:delete', async (_e, id: string, opts?: { keepGuard?: boolean }) => {
    invalidateGuardSession(id);
    return deleteAccount(id, opts);
  });

  ipcMain.handle('accounts:guard-code', async (_e, id: string): Promise<GuardCodeInfo | null> => {
    const acc = await getStoredAccount(id);
    const secret = acc?.guard?.sharedSecret ?? acc?.sharedSecret;
    if (!secret) return null;
    const offsetSec = getCachedTimeOffsetSec();
    const nowMs = Date.now();
    const { remainingSeconds } = getGuardEpochInfo(nowMs, offsetSec);
    return {
      code: generateSteamGuardCode(secret, nowMs, offsetSec),
      remainingSeconds,
    };
  });

  const promptGuardCode = (req: GuardPromptRequest): Promise<string | null> =>
    new Promise<string | null>((resolve) => {
      if (pendingGuardResolve) {
        const prev = pendingGuardResolve;
        pendingGuardResolve = null;
        prev(null);
      }
      pendingGuardResolve = resolve;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('steam:guard-prompt', req);
      } else {
        pendingGuardResolve = null;
        resolve(null);
      }
    });

  registerGuardIpc({
    getWindow: () => mainWindow,
    askGuardCode: promptGuardCode,
  });

  ipcMain.handle('settings:get', () => getSettings());
  ipcMain.handle('settings:update', (_e, patch: Partial<AppSettings>) => updateSettings(patch));

  ipcMain.handle('steam:status', async (): Promise<SteamStatus> => {
    const settings = await getSettings();
    const [install, autoInstall, detectedPaths] = await Promise.all([
      findSteamInstall(settings.steamPath),
      findSteamInstall(null),
      discoverSteamPaths(),
    ]);
    const activeUser = install ? await readAutoLoginUser(install.layout).catch(() => null) : null;
    return {
      found: install !== null,
      path: install?.layout.steamDir ?? (settings.steamPath ? normalizeSteamDir(settings.steamPath) : null),
      autoPath: autoInstall?.layout.steamDir ?? null,
      isCustom: settings.steamPath !== null,
      detectedPaths,
      activeUser,
    };
  });

  ipcMain.handle('steam:pick-dir', async (): Promise<PickSteamDirResult> => {
    if (!mainWindow) return { canceled: true, valid: false, path: null };
    const settings = await getSettings();
    const res = await dialog.showOpenDialog(mainWindow, {
      title: m(
        'Выберите папку со Steam (где лежит Steam.exe)',
        'Select Steam folder (containing Steam.exe)',
      ),
      defaultPath: settings.steamPath ?? undefined,
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) {
      return { canceled: true, valid: false, path: null };
    }
    const normalized = normalizeSteamDir(res.filePaths[0]);
    return {
      canceled: false,
      valid: isValidSteamDir(normalized),
      path: normalized,
    };
  });

  ipcMain.handle('steam:remove-saved-dir', (_e, dir: string) => removeSavedSteamPath(dir));

  ipcMain.handle('steam:clear-session', () => withSteamChange(
    { ok: false, message: busySteamMessage() },
    async () => clearSteamSession((await getSettings()).steamPath),
  ));

  // Ban & temporary cooldown checks (CS2 GC + GCPD + Steam CM + Public Profile)
  const sendCheckProgress = (evt: CheckProgressEvent) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('steam:check-progress', evt);
    }
  };

  ipcMain.handle('steam:cancel-check', () => {
    activeCheckAbort?.abort();
    activeCheckAbort = null;
  });

  ipcMain.handle(
    'steam:check-account',
    async (_e, accountId: string): Promise<AccountCheckResult | null> => {
      const acc = await getStoredAccount(accountId);
      if (!acc) return null;

      const settings = await getSettings();
      const controller = new AbortController();
      const prevAbort = activeCheckAbort;
      const onPrevAbort = () => controller.abort();
      prevAbort?.signal.addEventListener('abort', onPrevAbort, { once: true });

      sendCheckProgress({
        scope: 'vault',
        bulk: false,
        accountId: acc.id,
        state: 'checking',
        completed: 0,
        total: 1,
      });

      try {
        const result = await checkSteamAccount(acc, settings.steamPath, controller.signal);
        const saved = !controller.signal.aborted && await saveAccountCheck(acc, result);
        if (saved && result.steamId) await savePcCheck(result.steamId, result);
        sendCheckProgress({
          scope: 'vault',
          bulk: false,
          accountId: acc.id,
          state: result.status === 'ok' ? 'done' : 'error',
          completed: 1,
          total: 1,
          ...(saved ? { result } : {}),
        });
        return saved ? result : null;
      } finally {
        prevAbort?.signal.removeEventListener('abort', onPrevAbort);
      }
    },
  );

  ipcMain.handle(
    'steam:check-all',
    async (_e, accountIds?: string[]): Promise<{ checked: number; total: number; canceled: boolean }> => {
      activeCheckAbort?.abort();
      const controller = new AbortController();
      activeCheckAbort = controller;

      const settings = await getSettings();
      const all = await getAllStoredAccounts();
      const targets =
        Array.isArray(accountIds) && accountIds.length > 0
          ? all.filter((a) => accountIds.includes(a.id))
          : all;

      const total = targets.length;
      let completed = 0;

      try {
        for (let i = 0; i < targets.length; i++) {
          if (controller.signal.aborted) break;
          const acc = targets[i]!;
          sendCheckProgress({
            scope: 'vault',
            bulk: true,
            accountId: acc.id,
            state: 'checking',
            completed,
            total,
          });

          const result = await checkSteamAccount(acc, settings.steamPath, controller.signal);
          if (controller.signal.aborted) break;

          const saved = await saveAccountCheck(acc, result);
          if (saved && result.steamId) await savePcCheck(result.steamId, result);
          completed += 1;
          sendCheckProgress({
            scope: 'vault',
            bulk: true,
            accountId: acc.id,
            state: result.status === 'ok' ? 'done' : 'error',
            completed,
            total,
            ...(saved ? { result } : {}),
          });

          // Gentle pause between accounts to avoid Steam GC rate limits
          if (i < targets.length - 1 && !controller.signal.aborted) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 500);
              controller.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });
          }
        }
        return { checked: completed, total, canceled: controller.signal.aborted };
      } finally {
        if (activeCheckAbort === controller) activeCheckAbort = null;
      }
    },
  );

  // Local PC Steam accounts (scanned from loginusers.vdf / config.vdf)
  const buildPcAccountList = async (): Promise<PcSteamAccountView[]> => {
    const [settings, vaultAccounts, pcChecks] = await Promise.all([
      getSettings(),
      getAllStoredAccounts(),
      getPcChecks(),
    ]);
    const scanned = await scanPcSteamAccounts(settings.steamPath);
    return scanned.map((acc) => {
      const matched = matchVaultAccount(vaultAccounts, acc);
      const vCheck = matched?.lastCheck?.steamId === acc.steamId ? matched.lastCheck : null;
      const savedPc = pcChecks[acc.steamId];
      const pCheck = savedPc?.steamId === acc.steamId ? savedPc : null;
      const lastCheck =
        vCheck && pCheck
          ? vCheck.checkedAt >= pCheck.checkedAt
            ? vCheck
            : pCheck
          : (vCheck ?? pCheck);
      return {
        ...acc,
        vaultAccountId: matched?.id ?? null,
        lastCheck,
      };
    });
  };

  const checkPcAccount = async (
    target: { steamId: string; login: string; hasSavedSession: boolean },
    vaultAccounts: StoredSteamAccount[],
    steamPath: string | null,
    signal: AbortSignal,
  ): Promise<AccountCheckResult> => {
    const matched = matchVaultAccount(vaultAccounts, target, true);
    if (matched) {
      const result = await checkSteamAccount(matched, steamPath, signal);
      const saved = !signal.aborted && await saveAccountCheck(matched, result);
      if (saved && result.steamId === target.steamId) {
        await savePcCheck(target.steamId, result);
        return result;
      }
    }

    const result = await checkLocalPcSteamAccount({ ...target, customSteamPath: steamPath, signal });
    if (!signal.aborted && result.steamId === target.steamId) await savePcCheck(target.steamId, result);
    return result;
  };

  ipcMain.handle('pc:list', () => buildPcAccountList());

  ipcMain.handle(
    'pc:login',
    (_e, req: { steamId: string; login: string }): Promise<LoginResult> => withSteamChange(
      { ok: false, error: busySteamMessage() },
      async () => {
        const controller = new AbortController();
        activeLoginAbort = controller;
        const sendProgress = (evt: LoginProgressEvent) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('steam:login-progress', evt);
          }
        };
        try {
          const settings = await getSettings();
          return await switchToPcSteamAccount({
            steamId: req.steamId,
            login: req.login,
            customSteamPath: settings.steamPath,
            invisible: settings.steamInvisible,
            onProgress: sendProgress,
            signal: controller.signal,
          });
        } finally {
          if (activeLoginAbort === controller) activeLoginAbort = null;
        }
      },
    ),
  );

  ipcMain.handle('pc:remove', (_e, req: { steamId: string; login: string }) => withSteamChange(
    { ok: false, error: busySteamMessage() }, async () => {
      const settings = await getSettings();
      const res = await removePcSteamAccount(req.steamId, req.login, settings.steamPath);
      if (res.ok) await deletePcCheck(req.steamId);
      return res;
    },
  ));

  ipcMain.handle(
    'pc:check',
    async (_e, req: { steamId: string; login: string }): Promise<AccountCheckResult> => {
      activeCheckAbort?.abort();
      const controller = new AbortController();
      activeCheckAbort = controller;

      const settings = await getSettings();
      sendCheckProgress({
        scope: 'pc',
        bulk: false,
        accountId: req.steamId,
        state: 'checking',
        completed: 0,
        total: 1,
      });

      try {
        const [vaultAccounts, scanned] = await Promise.all([
          getAllStoredAccounts(),
          scanPcSteamAccounts(settings.steamPath),
        ]);
        const pcAcc = scanned.find((account) => account.steamId === req.steamId);
        const result = await checkPcAccount(
          pcAcc ?? { ...req, hasSavedSession: true }, vaultAccounts, settings.steamPath, controller.signal,
        );

        sendCheckProgress({
          scope: 'pc',
          bulk: false,
          accountId: req.steamId,
          state: controller.signal.aborted
            ? 'done'
            : result.status === 'ok'
              ? 'done'
              : 'error',
          completed: 1,
          total: 1,
          ...(controller.signal.aborted ? {} : { result }),
        });
        return result;
      } finally {
        if (activeCheckAbort === controller) activeCheckAbort = null;
      }
    },
  );

  ipcMain.handle(
    'pc:check-all',
    async (): Promise<{ checked: number; total: number; canceled: boolean }> => {
      activeCheckAbort?.abort();
      const controller = new AbortController();
      activeCheckAbort = controller;

      const settings = await getSettings();
      const [vaultAccounts, list] = await Promise.all([
        getAllStoredAccounts(),
        buildPcAccountList(),
      ]);

      const total = list.length;
      let completed = 0;

      try {
        for (let i = 0; i < list.length; i++) {
          if (controller.signal.aborted) break;
          const acc = list[i]!;

          sendCheckProgress({
            scope: 'pc',
            bulk: true,
            accountId: acc.steamId,
            state: 'checking',
            completed,
            total,
          });

          const result = await checkPcAccount(acc, vaultAccounts, settings.steamPath, controller.signal);

          if (controller.signal.aborted) break;

          completed += 1;
          sendCheckProgress({
            scope: 'pc',
            bulk: true,
            accountId: acc.steamId,
            state: result.status === 'ok' ? 'done' : 'error',
            completed,
            total,
            result,
          });

          // Gentle pause between accounts to avoid Steam GC rate limits
          if (i < list.length - 1 && !controller.signal.aborted) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 500);
              controller.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });
          }
        }
        return { checked: completed, total, canceled: controller.signal.aborted };
      } finally {
        if (activeCheckAbort === controller) activeCheckAbort = null;
      }
    },
  );

  ipcMain.handle('steam:guard-reply', (_e, code: string | null) => {
    if (pendingGuardResolve) {
      const resolve = pendingGuardResolve;
      pendingGuardResolve = null;
      resolve(code);
    }
  });

  ipcMain.handle('steam:cancel-login', () => {
    if (pendingGuardResolve) {
      const resolve = pendingGuardResolve;
      pendingGuardResolve = null;
      resolve(null);
    }
    activeLoginAbort?.abort();
  });

  ipcMain.handle('steam:login', (_e, accountId: string): Promise<LoginResult> => withSteamChange(
    { ok: false, error: busySteamMessage() },
    async () => {
      const controller = new AbortController();
      activeLoginAbort = controller;

      const sendProgress = (evt: LoginProgressEvent) => {
        if (evt.step !== 'waiting-guard' && pendingGuardResolve) {
          const resolve = pendingGuardResolve;
          pendingGuardResolve = null;
          resolve(null);
        }
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('steam:login-progress', evt);
        }
      };

      try {
        const acc = await getStoredAccount(accountId);
        if (!acc) return { ok: false, error: m('Аккаунт не найден', 'Account not found') };
        const settings = await getSettings();
        const result = await loginSteamAccount({
          account: acc,
          customSteamPath: settings.steamPath,
          invisible: settings.steamInvisible,
          onProgress: sendProgress,
          askGuardCode: (kind) =>
            new Promise<string | null>((resolve) => {
              pendingGuardResolve = resolve;
              const req: GuardPromptRequest = { accountId: acc.id, login: acc.login, kind };
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('steam:guard-prompt', req);
              } else {
                resolve(null);
              }
            }),
          signal: controller.signal,
        });

        if (result.ok) {
          await markLastLogin(acc.id).catch((err) => console.warn('[steam] could not save last login', err));
        }
        return result;
      } finally {
        if (activeLoginAbort === controller) activeLoginAbort = null;
        const resolve = pendingGuardResolve;
        pendingGuardResolve = null;
        resolve?.(null);
      }
    },
  ));
};

app.whenReady().then(() => {
  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
