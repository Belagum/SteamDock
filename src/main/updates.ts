import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { release as osRelease } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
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
const installScopes = [['CurrentUser', '/currentuser'], ['LocalMachine', '/allusers']] as const;

const runRegistryScript = (script: string, powershell: string): Promise<{ stdout: string }> => execFileAsync(
  powershell,
  ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
  { windowsHide: true, encoding: 'utf8', timeout: 5000 },
);

export async function findInstallScope(executable = process.execPath, runScript = runRegistryScript) {
  if (process.platform !== 'win32' || process.arch !== 'x64' ||
      process.env.PORTABLE_EXECUTABLE_FILE) return null;
  const root = process.env.SystemRoot || process.env.WINDIR;
  const powershell = root ? join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : null;
  if (!powershell || !isAbsolute(powershell) || !existsSync(powershell)) return null;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$locations = @{}',
    "foreach ($hive in @('CurrentUser', 'LocalMachine')) {",
    '  try {',
    '    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, [Microsoft.Win32.RegistryView]::Registry64)',
    `    $key = $base.OpenSubKey('${installKey}')`,
    '    if ($null -ne $key) {',
    "      $locations[$hive] = $key.GetValue('InstallLocation')",
    '      $key.Dispose()',
    '    }',
    '    $base.Dispose()',
    '  } catch {}',
    '}',
    'ConvertTo-Json -Compress -InputObject $locations',
  ].join('\n');
  try {
    const { stdout } = await runScript(script, powershell);
    const locations = JSON.parse(stdout) as Partial<Record<typeof installScopes[number][0], unknown>>;
    const executableDirectory = await realpath(dirname(executable));
    for (const [hive, scope] of installScopes) {
      const location = locations[hive];
      if (typeof location !== 'string' || !location) continue;
      const installedDirectory = await realpath(location).catch(() => null);
      if (installedDirectory && !relative(installedDirectory, executableDirectory)) return scope;
    }
  } catch {
    // Archives and unpacked builds need no installer scope.
  }
  return null;
}

export function registerUpdates(
  getWindow: () => BrowserWindow | null,
  { getInstallScope = findInstallScope, spawnInstaller = spawn }: {
    getInstallScope?: () => ReturnType<typeof findInstallScope>;
    spawnInstaller?: (path: string, args: string[], options: SpawnOptions) => ChildProcess;
  } = {},
) {
  const handle = mainWindowIpcHandler(getWindow);
  const currentVersion = app.getVersion();
  const enabled = app.isPackaged;
  const directory = join(app.getPath('userData'), 'updates');
  const preferencesFile = join(directory, 'preferences.json');
  const stagingDirectory = join(directory, 'staging');
  let prefs: UpdatePreferences = { automatic: true };
  let state: UpdateState = { enabled, currentVersion, automatic: true, notify: false, status: 'idle' };
  let candidate: Extract<ReturnType<typeof parseRelease>, { status: 'available' }> | null = null;
  let prepared: { asset: ReleaseAsset; path: string } | null = null;
  let saved: { asset: ReleaseAsset; path: string } | null = null;
  let transfer: AbortController | null = null;
  let downloadTask: Promise<void> | null = null;
  let checkTask: Promise<void> | null = null;
  let picking = false;
  let saving = false;
  let discarding = false;
  let nextReminder: ReturnType<typeof setTimeout> | undefined;
  let releaseShutdown: (() => void) | null = null;

  const publish = (patch: Partial<UpdateState> = {}) => {
    state = {
      ...state, ...patch, automatic: prefs.automatic, savedPackage: saved?.asset.name,
      notify: !!candidate && shouldNotify(prefs, candidate.release.version) &&
        (patch.status ?? state.status) !== 'installing',
    };
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send('updates:state', state);
  };

  const scope = enabled ? getInstallScope() : Promise.resolve(null);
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
    const entries = await lstat(stagingDirectory)
      .then((info) => info.isDirectory() ? readdir(stagingDirectory) : [])
      .catch(() => []);
    await Promise.allSettled([
      ...entries.filter((name) => name.startsWith('installer-')).map((name) =>
        rm(join(stagingDirectory, name), { recursive: true, force: true })),
      rm(join(directory, 'installer.part'), { force: true }),
      rm(join(directory, 'SteamDock-Setup.exe'), { force: true }),
    ]);
    publish();
  })();

  const removePrepared = async () => {
    const staged = prepared;
    prepared = null;
    if (staged) await rm(dirname(staged.path), { recursive: true, force: true }).catch(() => {});
  };
  const candidateStatus = () => prepared ? 'ready' : saved ? 'saved' : candidate ? 'available' : 'idle';

  const check = (manual: boolean): Promise<void> => {
    if (checkTask) return checkTask;
    checkTask = (async () => {
      await initialize;
      if (!enabled || picking || discarding || (!manual && !prefs.automatic) ||
          ['downloading', 'installing'].includes(state.status)) return;
      const previousVersion = candidate?.release.version;
      publish({ status: 'checking', error: undefined });
      try {
        const response = await fetch(latestRelease, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': `SteamDock/${currentVersion}` },
          redirect: 'error', signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          if (response.status === 403 || response.status === 429) {
            publish({ status: candidateStatus(), error: 'rate-limit' });
            return;
          }
          if (response.status !== 404) throw new Error('GitHub release request failed');
        }
        const result = response.status === 404 ? { status: 'no-release' } as const
          : parseRelease(await response.json(), currentVersion, {
              platform: process.platform, arch: process.arch, osRelease: osRelease(),
              variant: await scope ? 'installed' : process.env.PORTABLE_EXECUTABLE_FILE ? 'portable'
                : process.env.APPIMAGE ? 'appimage' : undefined,
            });
        const latest = result.status === 'available' ? result : null;
        const stillAvailable = (asset: ReleaseAsset) => latest?.release.version === previousVersion &&
          latest?.assets.some((file) => file.name === asset.name && file.digest === asset.digest &&
            file.size === asset.size);
        if (prepared && !stillAvailable(prepared.asset)) await removePrepared();
        if (saved && !stillAvailable(saved.asset)) saved = null;
        candidate = latest;
        publish({ release: candidate?.release, status: candidate ? candidateStatus() : result.status });
        scheduleReminder();
      } catch {
        publish({ status: candidateStatus(), error: 'check' });
      }
    })().finally(() => { checkTask = null; });
    return checkTask;
  };

  function scheduleReminder() {
    clearTimeout(nextReminder);
    if (!prefs.remind || prefs.remind.version !== candidate?.release.version || !prefs.automatic) return;
    const remaining = prefs.remind.until - Date.now();
    if (remaining > 0) nextReminder = setTimeout(() => {
      publish();
      scheduleReminder();
    }, Math.min(remaining, 24 * hour));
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

  async function download(asset: ReleaseAsset, savePath?: string) {
    const controller = new AbortController();
    transfer = controller;
    publish({ status: 'downloading', activePackage: asset.name, progress: undefined, error: undefined });
    let staging: string | undefined;
    let path: string | undefined;
    let file: Awaited<ReturnType<typeof open>> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let error: UpdateState['error'];
    const resetTimeout = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 30_000);
    };
    try {
      let destination = savePath;
      if (!destination) {
        await mkdir(stagingDirectory, { recursive: true, mode: 0o700 });
        staging = await mkdtemp(join(stagingDirectory, 'installer-'));
        destination = join(staging, asset.name);
      } else {
        const [destDirReal, stagingReal] = await Promise.all([
          realpath(dirname(destination)),
          realpath(stagingDirectory).catch((cause: NodeJS.ErrnoException) => {
            if (cause.code !== 'ENOENT') throw cause;
            return null;
          }),
        ]);
        if (stagingReal) {
          const subdir = relative(stagingReal, destDirReal);
          if (!isAbsolute(subdir) && subdir !== '..' && !subdir.startsWith(`..${sep}`)) {
            throw new Error('Cannot save a package in the update staging directory');
          }
        }
      }
      controller.signal.throwIfAborted();
      const tempPath = join(dirname(destination), `.steamdock-${randomUUID()}.part`);
      file = await open(tempPath, 'wx');
      path = tempPath;
      controller.signal.throwIfAborted();
      resetTimeout();
      const response = await fetchAsset(asset.url, controller.signal, fetch);
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error('Release download failed');
      }
      await writeVerifiedAsset(response.body, file.createWriteStream(), asset, controller.signal, (progress) => {
        resetTimeout();
        if (state.progress !== progress) publish({ progress });
      });
      if (process.platform !== 'win32' && asset.name.endsWith('.AppImage')) await chmod(path, 0o755);
      controller.signal.throwIfAborted();
      await rename(path, destination);
      path = undefined;
      if (asset.installable) {
        prepared = { asset, path: destination };
        staging = undefined;
      } else {
        saved = { asset, path: destination };
      }
    } catch (cause) {
      if (!controller.signal.aborted || timedOut) {
        error = cause instanceof UpdateIntegrityError ? 'integrity' : 'download';
      }
    } finally {
      clearTimeout(timeout);
      await file?.close().catch(() => {});
      if (path) await rm(path, { force: true }).catch(() => {});
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
      transfer = null;
      publish({
        status: candidateStatus(), activePackage: undefined, progress: undefined,
        ...(error ? { error } : {}),
      });
    }
  }

  handle('updates:get', async () => { await initialize; return state; });
  handle('updates:check', () => check(true));
  handle('updates:preference', (_event, choice: Parameters<typeof savePreference>[0], version?: string) =>
    savePreference(choice, version));
  handle('updates:download', async (_event, name: string) => {
    if (picking || downloadTask || !['available', 'saved'].includes(state.status)) return;
    const asset = candidate?.assets.find((file) => file.name === name);
    const window = getWindow();
    if (!asset || !window) return;
    let destination: string | undefined;
    if (!asset.installable) {
      picking = true;
      try {
        const result = await dialog.showSaveDialog(window, {
          defaultPath: join(app.getPath('downloads'), asset.name),
          properties: ['showOverwriteConfirmation'],
        });
        if (result.canceled || !result.filePath || window.isDestroyed()) return;
        destination = result.filePath;
      } catch {
        publish({ status: candidateStatus(), error: 'download' });
        return;
      } finally {
        picking = false;
      }
    }
    downloadTask = download(asset, destination).finally(() => { downloadTask = null; });
    await downloadTask;
  });
  handle('updates:cancel', async () => {
    transfer?.abort();
    if (state.status !== 'ready' || !prepared || discarding) return;
    discarding = true;
    try {
      await rm(dirname(prepared.path), { recursive: true, force: true });
      prepared = null;
      publish({ status: 'available', error: undefined });
    } catch {
      publish({ status: 'ready', error: 'download' });
    } finally {
      discarding = false;
    }
  });
  handle('updates:open-release', () => candidate && shell.openExternal(candidate.page));
  handle('updates:show-file', () => { if (saved) shell.showItemInFolder(saved.path); });
  handle('updates:install', async () => {
    if (state.status !== 'ready' || !prepared || discarding) return;
    const { asset, path } = prepared;
    publish({ status: 'installing', error: undefined });
    try {
      const installScope = await getInstallScope();
      if (!installScope) throw new Error('SteamDock installation no longer matches the registry');
      const valid = await verifyInstaller(path, asset).catch(() => false);
      if (!valid) {
        await removePrepared();
        publish({ status: 'available', error: 'integrity' });
        return;
      }
      releaseShutdown = reserveUpdateShutdown();
      if (!releaseShutdown) {
        publish({ status: 'ready', error: 'busy' });
        return;
      }
      const child = spawnInstaller(path, ['--updated', installScope], { detached: true, stdio: 'ignore' });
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
      releaseShutdown?.();
      clearTimeout(firstCheck);
      clearTimeout(nextReminder);
      clearInterval(periodicCheck);
    });
  }
}
