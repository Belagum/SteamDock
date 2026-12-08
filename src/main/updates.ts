import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { app, dialog, shell, type BrowserWindow } from 'electron';
import type { UpdatePreferences, UpdateState } from '@shared/updates';
import { mainWindowIpcHandler, reserveUpdateShutdown } from './ipc';
import {
  fetchAsset, latestRelease, parseRelease, shouldNotify, UpdateIntegrityError,
  verifyInstaller, writeVerifiedAsset, type ReleaseAsset,
} from './update-release';

const execFileAsync = promisify(execFile);
const hour = 60 * 60 * 1000;
// electron-builder derives this NSIS registry key from app.steamdock.desktop.
const installKey = 'Software\\53a649e5-2e1d-52ab-bcef-e008958e962a';

async function findInstallScope() {
  if (process.platform !== 'win32' || process.arch !== 'x64' ||
      process.env.PORTABLE_EXECUTABLE_FILE || !process.env.SystemRoot) return null;
  const executable = join(process.env.SystemRoot, 'System32', 'reg.exe');
  for (const [hive, scope] of [['HKCU', '/currentuser'], ['HKLM', '/allusers']] as const) {
    try {
      const { stdout } = await execFileAsync(
        executable, ['query', `${hive}\\${installKey}`, '/v', 'InstallLocation', '/reg:64'],
        { windowsHide: true, timeout: 3000 },
      );
      const location = /^\s*InstallLocation\s+REG_SZ\s+(.+?)\s*$/im.exec(stdout)?.[1];
      if (location && !relative(await realpath(location), await realpath(dirname(process.execPath)))) return scope;
    } catch {
      // An absent registry entry is expected for archives and unpacked builds.
    }
  }
  return null;
}

export function registerUpdates(getWindow: () => BrowserWindow | null) {
  const handle = mainWindowIpcHandler(getWindow);
  const currentVersion = app.getVersion();
  const enabled = app.isPackaged;
  const directory = join(app.getPath('userData'), 'updates');
  const preferencesFile = join(directory, 'preferences.json');
  const installerPath = join(directory, 'SteamDock-Setup.exe');
  const installerPart = join(directory, 'installer.part');
  let prefs: UpdatePreferences = { automatic: true };
  let state: UpdateState = { enabled, currentVersion, automatic: true, notify: false, status: 'idle' };
  let candidate: ReturnType<typeof parseRelease> = null;
  let prepared: ReleaseAsset | null = null;
  let savedPath: string | null = null;
  let transfer: AbortController | null = null;
  let downloadTask: Promise<void> | null = null;
  let checkTask: Promise<void> | null = null;
  let saving = false;
  let nextReminder: ReturnType<typeof setTimeout> | undefined;
  let releaseShutdown: (() => void) | null = null;

  const publish = (patch: Partial<UpdateState> = {}) => {
    state = {
      ...state, ...patch, automatic: prefs.automatic,
      notify: !!candidate && shouldNotify(prefs, candidate.release.version) &&
        (patch.status ?? state.status) !== 'installing',
    };
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send('updates:state', state);
  };

  const scope = enabled ? findInstallScope() : Promise.resolve(null);
  const initialize = (async () => {
    if (!enabled) return;
    try {
      const value = JSON.parse(await readFile(preferencesFile, 'utf8')) as Partial<UpdatePreferences>;
      prefs = {
        automatic: value.automatic !== false,
        skipped: typeof value.skipped === 'string' ? value.skipped : undefined,
        remind: typeof value.remind?.version === 'string' && Number.isFinite(value.remind.until)
          ? value.remind : undefined,
      };
    } catch { /* Missing or unreadable preferences use the defaults. */ }
    await Promise.all([installerPart, installerPath].map((path) => rm(path, { force: true }).catch(() => {})));
    publish();
  })();

  const check = (manual: boolean): Promise<void> => {
    if (checkTask) return checkTask;
    checkTask = (async () => {
      await initialize;
      if (!enabled || (!manual && !prefs.automatic) ||
          ['downloading', 'ready', 'installing'].includes(state.status)) return;
      const previousVersion = candidate?.release.version;
      publish({ status: 'checking', error: undefined });
      try {
        const response = await fetch(latestRelease, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': `SteamDock/${currentVersion}` },
          redirect: 'error', signal: AbortSignal.timeout(15_000),
        });
        if (response.status === 403 || response.status === 429) {
          publish({ status: savedPath ? 'saved' : candidate ? 'available' : 'idle', error: 'rate-limit' });
          return;
        }
        if (response.status !== 404 && !response.ok) throw new Error('GitHub release request failed');
        candidate = response.status === 404 ? null : parseRelease(await response.json(), currentVersion, {
          platform: process.platform, arch: process.arch,
          variant: await scope ? 'installed' : process.env.PORTABLE_EXECUTABLE_FILE ? 'portable'
            : process.env.APPIMAGE ? 'appimage' : undefined,
        });
        if (previousVersion !== candidate?.release.version) savedPath = null;
        const status = candidate ? (savedPath ? 'saved' : 'available')
          : response.status === 404 ? 'no-release' : 'current';
        publish({ release: candidate?.release, status });
        scheduleReminder();
      } catch {
        publish({ status: savedPath ? 'saved' : candidate ? 'available' : 'idle', error: 'check' });
      }
    })().finally(() => { checkTask = null; });
    return checkTask;
  };

  function scheduleReminder() {
    clearTimeout(nextReminder);
    if (!prefs.remind || prefs.remind.version !== candidate?.release.version || !prefs.automatic) return;
    const remaining = prefs.remind.until - Date.now();
    if (remaining > 0) nextReminder = setTimeout(() => publish(), Math.min(remaining, 24 * hour));
  }

  const savePreference = async (choice: 'later' | 'skip' | 'enable' | 'disable', version?: string) => {
    await initialize;
    if (!enabled || saving || !['later', 'skip', 'enable', 'disable'].includes(choice)) return;
    if ((choice === 'later' || choice === 'skip') && version !== candidate?.release.version) return;
    const next = { ...prefs };
    if (choice === 'enable' || choice === 'disable') next.automatic = choice === 'enable';
    if (choice === 'later' && version) next.remind = { version, until: Date.now() + 24 * hour };
    if (choice === 'skip') next.skipped = version;
    saving = true;
    const temp = `${preferencesFile}.part`;
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(temp, JSON.stringify(next));
      await rename(temp, preferencesFile);
      prefs = next;
      publish({ error: undefined });
      scheduleReminder();
    } catch {
      await rm(temp, { force: true }).catch(() => {});
      publish({ error: 'preferences' });
    } finally {
      saving = false;
    }
    if (choice === 'enable' && prefs.automatic) void check(false);
  };

  async function download(name: string) {
    const asset = candidate?.assets.find((file) => file.name === name);
    const window = getWindow();
    if (!asset || !window || !['available', 'saved'].includes(state.status)) return;
    const controller = new AbortController();
    transfer = controller;
    publish({ status: 'downloading', progress: undefined, error: undefined });
    let path: string | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const resetTimeout = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 30_000);
    };
    try {
      let destination = installerPath;
      if (asset.installable) {
        await mkdir(directory, { recursive: true });
        path = installerPart;
      } else {
        const result = await dialog.showSaveDialog(window, {
          defaultPath: join(app.getPath('downloads'), asset.name),
          properties: ['showOverwriteConfirmation'],
        });
        if (result.canceled || !result.filePath) return;
        destination = result.filePath;
        path = join(dirname(destination), `.steamdock-${randomUUID()}.part`);
      }
      controller.signal.throwIfAborted();
      resetTimeout();
      const response = await fetchAsset(asset.url, controller.signal, fetch);
      if (!response.ok || !response.body) throw new Error('Release download failed');
      await writeVerifiedAsset(response.body, path, asset, controller.signal, (progress) => {
        resetTimeout();
        if (state.progress !== progress) publish({ progress });
      });
      controller.signal.throwIfAborted();
      await rename(path, destination);
      path = undefined;
      if (asset.installable) prepared = asset;
      else savedPath = destination;
      publish({ status: asset.installable ? 'ready' : 'saved', progress: undefined });
    } catch (error) {
      if (!controller.signal.aborted || timedOut) {
        publish({ error: error instanceof UpdateIntegrityError ? 'integrity' : 'download' });
      }
    } finally {
      clearTimeout(timeout);
      if (path) await rm(path, { force: true }).catch(() => {});
      transfer = null;
      if (state.status === 'downloading') {
        publish({ status: savedPath ? 'saved' : 'available', progress: undefined });
      }
    }
  }

  handle('updates:get', async () => { await initialize; return state; });
  handle('updates:check', () => check(true));
  handle('updates:preference', (_event, choice: Parameters<typeof savePreference>[0], version?: string) =>
    savePreference(choice, version));
  handle('updates:download', (_event, name: string) => {
    if (downloadTask) return downloadTask;
    downloadTask = download(name).finally(() => { downloadTask = null; });
    return downloadTask;
  });
  handle('updates:cancel', () => transfer?.abort());
  handle('updates:open-release', () => candidate && shell.openExternal(candidate.page));
  handle('updates:show-file', () => { if (savedPath) shell.showItemInFolder(savedPath); });
  handle('updates:install', async () => {
    if (state.status !== 'ready' || !prepared) return;
    const asset = prepared;
    publish({ status: 'installing', error: undefined });
    try {
      const installScope = await findInstallScope();
      if (!installScope) throw new Error('SteamDock installation no longer matches the registry');
      const valid = await verifyInstaller(installerPath, asset).catch(() => false);
      if (!valid) {
        prepared = null;
        await rm(installerPath, { force: true }).catch(() => {});
        publish({ status: 'available', error: 'integrity' });
        return;
      }
      releaseShutdown = reserveUpdateShutdown();
      if (!releaseShutdown) {
        publish({ status: 'ready', error: 'busy' });
        return;
      }
      const child = spawn(installerPath, ['--updated', installScope], { detached: true, stdio: 'ignore' });
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.unref();
      app.quit();
    } catch {
      releaseShutdown?.();
      releaseShutdown = null;
      publish({ status: 'ready', error: 'install' });
    }
  });

  if (enabled) {
    const firstCheck = setTimeout(() => void check(false), 3000);
    const periodicCheck = setInterval(() => void check(false), 6 * hour);
    app.on('before-quit', (event) => {
      if (!downloadTask) return;
      event.preventDefault();
      transfer?.abort();
      void downloadTask.then(() => app.quit());
    });
    app.once('will-quit', () => {
      clearTimeout(firstCheck);
      clearTimeout(nextReminder);
      clearInterval(periodicCheck);
    });
  }
}
