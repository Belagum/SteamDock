import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardSlotEndMs } from '@shared/guard-time';
import type {
  AccountCheckResult,
  AccountPinResult,
  AppSettings,
  BulkImportOptions,
  CheckProgressEvent,
  ClipboardWriteOptions,
  GuardCodeInfo,
  GuardPromptReply,
  GuardPromptRequest,
  LoginOptions,
  LoginProgressEvent,
  LoginResult,
  PcRemoveResult,
  PcSteamAccountView,
  PickSteamDirResult,
  SteamAccountInput,
  SteamStatus,
  WorkshopPreferenceResult,
} from '@shared/types';
import { BrowserWindow, app, clipboard, dialog, session } from 'electron';
import { isPinRequest, normalizePinLogin, pcPinKey, resolvePinKey, steamIdFromPinKey } from './account-pins';
import { createClipboardWriter } from './clipboard';
import { m } from './i18n';
import { mainWindowIpcHandler } from './ipc';
import { registerUpdates } from './updates';
import { checkSteamAccount } from './steam/checker';
import { clearSteamSession } from './steam/clear-session';
import { registerGuardIpc } from './steam/guard-ipc';
import { clearVolatileMobileToken, invalidateGuardSession } from './steam/guard-session';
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
import { checkPcSteamAccount } from './steam/pc-check';
import { readAutoLoginUser } from './steam/registry';
import { invalidMafileInput, isMafileContent, resolveMafileItems, stagedMafiles, stagedMafileUnavailable } from './steam/staged-mafiles';
import { unsubscribeWorkshopOnLogin } from './steam/workshop';
import { isLoginOptions, isWorkshopPreferenceRequest } from './workshop-preferences';
import {
  bulkImportAccounts,
  deleteAccount,
  clearPcAccountMetadata,
  getAllStoredAccounts,
  getPcChecks,
  getPcPinViews,
  getLoginSettings,
  getSettings,
  getStoredAccount,
  listAccounts,
  markLastLogin,
  removeSavedSteamPath,
  saveAccountCheck,
  savePcCheck,
  setAccountPin,
  setWorkshopPreference,
  updateSettings,
  upsertAccount,
  verifyLoginSnapshot,
} from './store';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

let mainWindow: BrowserWindow | null = null;
let activeLoginAbort: AbortController | null = null;
let activeWorkshopAbort: AbortController | null = null;
let activeCheckAbort: AbortController | null = null;
type GuardPromptOwner = 'login' | 'guard-connect';
const pendingGuardPrompts = new Map<string, {
  owner: GuardPromptOwner;
  operation: AbortSignal;
  resolve: (code: string | null) => void;
}>();

const dismissGuardPrompts = (owner: GuardPromptOwner, operation: AbortSignal): void => {
  for (const prompt of pendingGuardPrompts.values()) {
    if (prompt.owner === owner && prompt.operation === operation) prompt.resolve(null);
  }
};

const promptGuardCode = (
  owner: GuardPromptOwner,
  operation: AbortSignal,
  req: Omit<GuardPromptRequest, 'requestId'>,
): Promise<string | null> => {
  const window = mainWindow;
  if (!window || window.isDestroyed() || operation.aborted) return Promise.resolve(null);
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const onAbort = () => settle(null);
    const settle = (code: string | null) => {
      pendingGuardPrompts.delete(requestId);
      operation.removeEventListener('abort', onAbort);
      resolve(code);
      if (!window.isDestroyed()) window.webContents.send('steam:guard-prompt-dismiss', requestId);
    };
    pendingGuardPrompts.set(requestId, { owner, operation, resolve: settle });
    operation.addEventListener('abort', onAbort, { once: true });
    window.webContents.send('steam:guard-prompt', { ...req, requestId });
  });
};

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

  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.on('will-frame-navigate', (event) => event.preventDefault());
  mainWindow.webContents.on('will-redirect', (event) => event.preventDefault());
  mainWindow.webContents.on('did-start-loading', () => stagedMafiles.clear());
  mainWindow.webContents.on('render-process-gone', () => stagedMafiles.clear());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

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
    activeWorkshopAbort?.abort();
    stagedMafiles.clear();
    for (const prompt of pendingGuardPrompts.values()) prompt.resolve(null);
    mainWindow = null;
  });

  const devUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL;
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
  const sameLogin = (account: StoredSteamAccount) => account.login.toLowerCase() === login;
  const verified = (account: StoredSteamAccount) => account.steamId === target.steamId && !account.steamIdFromGuard;
  return accounts.find((account) => verified(account) && sameLogin(account)) ??
    accounts.find(verified) ??
    accounts.find((account) => account.steamId === target.steamId && sameLogin(account)) ??
    (allowUnverified
      ? accounts.find((account) => account.steamId === null && sameLogin(account))
      : undefined);
};

let steamChangeInProgress = false;
const busySteamMessage = () => m('Операция Steam уже выполняется', 'Another Steam operation is in progress');

const isAccountOnPc = async (steamId: string, steamPath: string | null, login?: string): Promise<boolean> =>
  (await scanPcSteamAccounts(steamPath).catch(() => [])).some((account) =>
    account.steamId === steamId && (login === undefined || normalizePinLogin(account.login) === normalizePinLogin(login)));

let pendingPcAccountChange = Promise.resolve();
const withPcAccountChange = <Result>(run: () => Promise<Result>): Promise<Result> => {
  const change = pendingPcAccountChange.then(run);
  pendingPcAccountChange = change.then(() => {}, () => {});
  return change;
};

const confirmPcPresence = async (steamId: string | null): Promise<string | undefined> =>
  steamId && await isAccountOnPc(steamId, (await getSettings()).steamPath) ? steamId : undefined;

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
  const handle = mainWindowIpcHandler(() => mainWindow);
  handle('window:minimize', () => mainWindow?.minimize());
  handle('window:toggle-maximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  handle('window:close', () => mainWindow?.close());
  handle('window:is-maximized', () => mainWindow?.isMaximized() ?? false);

  const writeClipboardText = createClipboardWriter(clipboard);
  handle('app:copy-text', (_e, text: string, options?: number | ClipboardWriteOptions) =>
    writeClipboardText(String(text ?? ''), options),
  );

  handle('accounts:list', () => listAccounts());
  handle('accounts:upsert', async (_e, input: SteamAccountInput) => {
    const { stagedId, ...account } = input;
    if ((stagedId !== undefined && (account.clearGuard || account.guard !== undefined)) ||
        (account.guard !== undefined && !isMafileContent(account.guard))) {
      return { ok: false as const, error: invalidMafileInput() };
    }
    const file = typeof stagedId === 'string' ? stagedMafiles.acquire(stagedId) : undefined;
    if (stagedId !== undefined && !file) {
      return { ok: false as const, error: stagedMafileUnavailable() };
    }
    let committed = false;
    try {
      const res = await upsertAccount(file ? { ...account, guard: file.content } : account);
      if (res.ok) {
        committed = true;
        clearVolatileMobileToken(res.account.id);
        invalidateGuardSession(res.account.id);
      }
      return res;
    } finally {
      file?.finish(committed);
    }
  });
  handle('accounts:bulk-import', async (_e, text: string, opts?: BulkImportOptions) => {
    const validOptions = opts === undefined || (opts && typeof opts === 'object' && !Array.isArray(opts) &&
      (opts.importUnmatchedAsStandalone === undefined || typeof opts.importUnmatchedAsStandalone === 'boolean'));
    const batch = validOptions && typeof text === 'string'
      ? resolveMafileItems(opts?.mafiles === undefined ? [] : opts.mafiles, 'bulk')
      : { ok: false as const, errors: [invalidMafileInput()] };
    if (!batch.ok) {
      return {
        added: 0, linkedMafiles: 0, addedStandalone: 0, skipped: batch.errors.length,
        errors: batch.errors.slice(0, 6), mafileResults: [], importedLineIndices: [],
      };
    }
    try {
      const result = await bulkImportAccounts(text, { ...opts, mafiles: batch.items });
      batch.finish(result.mafileResults);
      return { ...result, mafileResults: batch.resultsForRequest(result.mafileResults) };
    } finally {
      batch.finish();
    }
  });
  handle('accounts:delete', (_e, id: string, opts?: { keepGuard?: boolean }) => withPcAccountChange(async () => {
    clearVolatileMobileToken(id);
    invalidateGuardSession(id);
    const target = await getStoredAccount(id);
    const steamId = target && steamIdFromPinKey(resolvePinKey(target));
    const confirmedPcSteamId = await confirmPcPresence(steamId);
    await deleteAccount(id, {
      keepGuard: opts?.keepGuard, onPc: Boolean(confirmedPcSteamId), expectedPcSteamId: confirmedPcSteamId,
    });
    invalidateGuardSession(id);
  }));

  handle('pins:set', async (_e, request: unknown): Promise<AccountPinResult> => {
    if (!isPinRequest(request)) {
      return { ok: false, error: m('Некорректный запрос закрепления', 'Invalid account pin request') };
    }
    try {
      return await setAccountPin(request, isAccountOnPc);
    } catch {
      return { ok: false, error: m('Не удалось сохранить закрепление аккаунта', 'Could not save the account pin') };
    }
  });

  handle('workshop:set-preference', async (_e, request: unknown): Promise<WorkshopPreferenceResult> => {
    if (!isWorkshopPreferenceRequest(request)) {
      return { ok: false, error: m('Некорректная настройка Мастерской', 'Invalid Workshop preference') };
    }
    if (steamChangeInProgress) return { ok: false, error: busySteamMessage() };
    try {
      return await setWorkshopPreference(request, isAccountOnPc);
    } catch {
      return { ok: false, error: m('Не удалось сохранить исключение Мастерской', 'Could not save the Workshop exception') };
    }
  });

  handle('accounts:guard-code', async (_e, id: string): Promise<GuardCodeInfo | null> => {
    const acc = await getStoredAccount(id);
    const secret = acc?.guard?.sharedSecret ?? acc?.sharedSecret;
    if (!secret) return null;
    const offsetSec = getCachedTimeOffsetSec();
    const nowMs = Date.now();
    const { epochSlot, remainingSeconds } = getGuardEpochInfo(nowMs, offsetSec);
    return {
      code: generateSteamGuardCode(secret, nowMs, offsetSec),
      remainingSeconds,
      expiresAt: guardSlotEndMs(epochSlot, offsetSec),
    };
  });

  registerGuardIpc({
    getWindow: () => mainWindow,
    askGuardCode: (req, operation) => promptGuardCode('guard-connect', operation, req),
    dismissGuardPrompts: (operation) => dismissGuardPrompts('guard-connect', operation),
    withPcPresence: (steamId, run) => withPcAccountChange(async () => run(await confirmPcPresence(steamId))),
  });

  handle('settings:get', () => getSettings());
  handle('settings:update', async (_e, patch: Partial<AppSettings>) => {
    const settings = await updateSettings(patch);
    if (!settings.unsubscribeWorkshopOnLogin) activeWorkshopAbort?.abort();
    return settings;
  });

  handle('steam:status', async (): Promise<SteamStatus> => {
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

  handle('steam:pick-dir', async (): Promise<PickSteamDirResult> => {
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

  handle('steam:remove-saved-dir', (_e, dir: string) => removeSavedSteamPath(dir));

  handle('steam:clear-session', () => withSteamChange(
    { ok: false, message: busySteamMessage() },
    async () => clearSteamSession((await getSettings()).steamPath),
  ));

  // Ban & temporary cooldown checks (CS2 GC + GCPD + Steam CM + Public Profile)
  const sendCheckProgress = (evt: CheckProgressEvent) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('steam:check-progress', evt);
    }
  };

  handle('steam:cancel-check', () => {
    activeCheckAbort?.abort();
    activeCheckAbort = null;
  });

  handle(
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
        const saved = controller.signal.aborted ? null : await saveAccountCheck(acc, result);
        const pcResult = saved && result.steamId
          ? await savePcCheck(result.steamId, result).catch(() => undefined) : undefined;
        sendCheckProgress({
          scope: 'vault',
          bulk: false,
          accountId: acc.id,
          state: result.status === 'ok' ? 'done' : 'error',
          completed: 1,
          total: 1,
          ...(saved ? { ...saved, pcResult } : {}),
        });
        return saved?.result ?? null;
      } finally {
        prevAbort?.signal.removeEventListener('abort', onPrevAbort);
      }
    },
  );

  handle(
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
          const pcResult = saved && result.steamId
            ? await savePcCheck(result.steamId, result).catch(() => undefined) : undefined;
          completed += 1;
          sendCheckProgress({
            scope: 'vault',
            bulk: true,
            accountId: acc.id,
            state: result.status === 'ok' ? 'done' : 'error',
            completed,
            total,
            ...(saved ? { ...saved, pcResult } : {}),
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
    const [settings, vaultAccounts, pcChecks, pcPinView] = await Promise.all([
      getSettings(),
      getAllStoredAccounts(),
      getPcChecks(),
      getPcPinViews(),
    ]);
    const scanned = await scanPcSteamAccounts(settings.steamPath);
    return scanned.map((acc) => {
      const matched = matchVaultAccount(vaultAccounts, acc);
      const vCheck = matched?.lastCheck?.steamId === acc.steamId ? matched.lastCheck : null;
      const savedPc = pcChecks[acc.steamId];
      const pCheck = savedPc?.steamId === acc.steamId ? savedPc : null;
      const lastCheck =
        vCheck && pCheck
          ? vCheck.checkedAt > pCheck.checkedAt
            ? vCheck
            : pCheck
          : (vCheck ?? pCheck);
      return {
        ...acc,
        ...pcPinView(acc.steamId),
        vaultAccountId: matched?.id ?? null,
        lastCheck,
      };
    });
  };

  const checkPcAccount = (
    target: { steamId: string; login: string; hasSavedSession: boolean },
    vaultAccounts: StoredSteamAccount[],
    steamPath: string | null,
    signal: AbortSignal,
  ): Promise<AccountCheckResult> => checkPcSteamAccount(
    { ...target, customSteamPath: steamPath, signal },
    matchVaultAccount(vaultAccounts, target, true),
    undefined,
    (accountId, saved) => sendCheckProgress({
      scope: 'vault',
      bulk: false,
      accountId,
      state: saved.result.status === 'ok' ? 'done' : 'error',
      completed: 1,
      total: 1,
      ...saved,
    }),
  );

  handle('pc:list', () => buildPcAccountList());

  const sendLoginProgress = (evt: LoginProgressEvent) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('steam:login-progress', evt);
  };

  const invalidLoginOptions = () => ({ ok: false, error: m('Некорректные параметры входа', 'Invalid sign-in options') });

  // The launch has already committed. A failed or canceled cleanup must not roll it back.
  const finishLogin = async (
    target: { steamId: string; login: string },
    settings: Awaited<ReturnType<typeof getLoginSettings>>,
    controller: AbortController,
    options?: LoginOptions,
    account?: StoredSteamAccount,
  ): Promise<LoginResult> => {
    const accountId = account?.id ?? target.steamId;
    const result: LoginResult = { ok: true };
    // A first password sign-in may only have a vault key until the login resolves its SteamID.
    const steamKey = pcPinKey(target.steamId);
    const originalKey = account ? resolvePinKey(account) : steamKey;
    const isExcluded = (snapshot: typeof settings) =>
      snapshot.workshopExclusions.has(originalKey) || snapshot.workshopExclusions.has(steamKey);
    if (settings.unsubscribeWorkshopOnLogin && (options?.skipWorkshop || isExcluded(settings))) {
      result.workshop = { status: 'skipped', removed: 0 };
    } else if (settings.unsubscribeWorkshopOnLogin) {
      activeWorkshopAbort = controller;
      try {
        sendLoginProgress({ accountId, step: 'workshop' });
        result.workshop = await unsubscribeWorkshopOnLogin(target, controller.signal, async () => {
          const current = await getLoginSettings();
          return !!mainWindow && current.unsubscribeWorkshopOnLogin && !isExcluded(current) && current.steamPath === settings.steamPath &&
            (!account || await verifyLoginSnapshot(account, target.steamId));
        }, (done, total) => sendLoginProgress({ accountId, step: 'workshop', message: `${done}/${total}` }));
      } finally {
        activeWorkshopAbort = null;
      }
    }
    sendLoginProgress({ accountId, step: 'done' });
    return result;
  };

  handle(
    'pc:login',
    (_e, req: { steamId: string; login: string }, options?: LoginOptions): Promise<LoginResult> => withSteamChange(
      { ok: false, error: busySteamMessage() },
      async () => {
        if (!isLoginOptions(options)) return invalidLoginOptions();
        const controller = new AbortController();
        activeLoginAbort = controller;
        try {
          const settings = await getLoginSettings();
          const result = await switchToPcSteamAccount({
            steamId: req.steamId,
            login: req.login,
            customSteamPath: settings.steamPath,
            invisible: settings.steamInvisible,
            onProgress: sendLoginProgress,
            signal: controller.signal,
          });
          if (!result.ok) return result;
          return await finishLogin(req, settings, controller, options);
        } finally {
          if (activeLoginAbort === controller) activeLoginAbort = null;
        }
      },
    ),
  );

  handle('pc:remove', (_e, req: { steamId: string; login: string }) => withSteamChange<PcRemoveResult>(
    { ok: false, error: busySteamMessage() }, () => withPcAccountChange(async () => {
      const settings = await getSettings();
      const res = await removePcSteamAccount(req.steamId, req.login, settings.steamPath);
      if (res.ok) {
        try {
          await clearPcAccountMetadata(req.steamId);
        } catch {
          return {
            ok: false,
            removed: true,
            error: m(
              'Аккаунт удалён из Steam, но не удалось очистить данные SteamDock.',
              'The account was removed from Steam, but SteamDock could not clear its saved metadata.',
            ),
          };
        }
      }
      return res;
    }),
  ));

  handle(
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

  handle(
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

  handle('steam:guard-reply', (_e, reply: GuardPromptReply | string | null) => {
    const requestId = reply && typeof reply === 'object' ? reply.requestId : undefined;
    const code = reply && typeof reply === 'object' ? reply.code : reply;
    if (code !== null && typeof code !== 'string') return;
    if (requestId !== undefined) {
      if (typeof requestId === 'string') pendingGuardPrompts.get(requestId)?.resolve(code);
    } else if (pendingGuardPrompts.size === 1) {
      pendingGuardPrompts.values().next().value?.resolve(code);
    }
  });

  handle('steam:cancel-login', () => {
    const controller = activeLoginAbort;
    if (!controller) return;
    controller.abort();
    dismissGuardPrompts('login', controller.signal);
  });

  handle('steam:login', (_e, accountId: string, options?: LoginOptions): Promise<LoginResult> => withSteamChange(
    { ok: false, error: busySteamMessage() },
    async () => {
      if (!isLoginOptions(options)) return invalidLoginOptions();
      const controller = new AbortController();
      activeLoginAbort = controller;

      const sendProgress = (evt: LoginProgressEvent) => {
        if (evt.step !== 'waiting-guard') dismissGuardPrompts('login', controller.signal);
        sendLoginProgress(evt);
      };

      try {
        const acc = await getStoredAccount(accountId);
        if (!acc) return { ok: false, error: m('Аккаунт не найден', 'Account not found') };
        const settings = await getLoginSettings();
        const result = await loginSteamAccount({
          account: acc,
          customSteamPath: settings.steamPath,
          invisible: settings.steamInvisible,
          onProgress: sendProgress,
          askGuardCode: (kind) => promptGuardCode('login', controller.signal, {
            accountId: acc.id, login: acc.login, kind,
          }),
          verifyAccount: (steamId) => verifyLoginSnapshot(acc, steamId),
          signal: controller.signal,
        });

        if (!result.ok) return result;
        await markLastLogin(acc, result.steamId)
          .catch((err) => console.warn('[steam] could not save last login', err));
        return await finishLogin(result, settings, controller, options, acc);
      } finally {
        if (activeLoginAbort === controller) activeLoginAbort = null;
        dismissGuardPrompts('login', controller.signal);
      }
    },
  ));
};

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  registerIpc();
  registerUpdates(() => mainWindow);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
