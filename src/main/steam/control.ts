import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { sep } from 'node:path';
import { promisify } from 'node:util';
import { m } from '../i18n';
import {
  type SteamInstall,
  readActiveSteamPid,
  readRegisteredSteamExe,
  samePath,
} from './paths';
import { findDarwinPids } from './proc-darwin';
import { findLinuxPids, signalPids, waitUntilGone } from './proc-linux';
import {
  STEAM_WEBHELPER_IMAGE,
  killSteamMainProcess,
  killSteamWebHelpers,
  listSteamPids,
  waitForSteamExit,
  waitForSteamWebHelpersExit,
} from './process';
import { isProcessRunning, resolveWin32SystemExe, sleepAbortable } from './processes';
import { cleanSpawnEnv } from './spawn-env';

const execFileAsync = promisify(execFile);
const FLATPAK_APP = 'com.valvesoftware.Steam';
const FLATPAK_STARTUP_GRACE_MS = 2000;

type Logger = { info: (msg: string) => void; warn: (msg: string, err?: unknown) => void };

const NOT_CLIENT_DIRS = ['steamapps', 'SteamApps', 'compatibilitytools.d'];

export const isSteamClientExe = (exe: string | null, steamDir: string): boolean => {
  if (!exe) return false;
  const root = steamDir.endsWith(sep) ? steamDir : steamDir + sep;
  if (!exe.startsWith(root)) return false;
  const rel = exe.slice(root.length);
  return !NOT_CLIENT_DIRS.some((dir) => rel === dir || rel.startsWith(dir + sep));
};

const linuxClientPids = (steamDir: string): Promise<number[]> =>
  findLinuxPids((proc) => isSteamClientExe(proc.exe, steamDir));

export const darwinAppBundleRoot = (command: string): string | null => {
  const idx = command.lastIndexOf('.app/');
  return idx === -1 ? null : command.slice(0, idx + 4);
};

const darwinClientPids = (steamDir: string, appBundle: string | null): Promise<number[]> =>
  findDarwinPids((proc) => {
    const roots = appBundle ? [steamDir, appBundle] : [steamDir];
    return roots.some((root) => isSteamClientExe(proc.command, root));
  });

const flatpakRunning = async (): Promise<boolean> => {
  const { stdout } = await execFileAsync('flatpak', ['ps', '--columns=application']);
  return stdout.split('\n').some((line) => line.trim() === FLATPAK_APP);
};

const flatpakKill = async (): Promise<void> => {
  await execFileAsync('flatpak', ['kill', FLATPAK_APP]).catch(() => {});
};

const WIN32_EXIT_URI_DELAY_MS = 3500;
const WIN32_POST_EXIT_SETTLE_MS = 250;

const spawnWin32ShellStart = (target: string): ChildProcess => {
  const cmd = process.env.ComSpec || resolveWin32SystemExe('cmd.exe');
  const child = spawn(cmd, ['/c', 'start', '', target], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: false,
    env: cleanSpawnEnv(),
  });
  return child;
};

const waitForSpawn = (child: ChildProcess, startupGraceMs = 0): Promise<void> => new Promise((resolve, reject) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (err?: Error) => {
    clearTimeout(timer);
    child.off('error', finish);
    child.off('spawn', onSpawn);
    child.off('exit', onExit);
    child.unref();
    if (err) reject(err);
    else resolve();
  };
  const onSpawn = () => {
    if (startupGraceMs > 0) timer = setTimeout(finish, startupGraceMs);
    else finish();
  };
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (code === 0) finish();
    else finish(new Error(m('Сбой запуска Steam через Flatpak: ', 'Steam Flatpak launcher failed: ') + (signal ?? code)));
  };
  child.once('error', finish);
  child.once('spawn', onSpawn);
  if (startupGraceMs > 0) child.once('exit', onExit);
});

const requestShellExit = (log: Logger): void => {
  void waitForSpawn(spawnWin32ShellStart('steam://exit')).catch((err) => log.warn('[steam] cmd start failed for Steam exit', err));
};

const requestShutdown = (
  install: SteamInstall,
  log: Logger,
  onError?: (err: Error) => void,
): void => {
  const asker = spawn(install.launcher.command, [...install.launcher.args, '-shutdown'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: false,
    env: cleanSpawnEnv(),
  });
  asker.on('error', (err) => {
    log.warn('[steam] could not run the launcher for -shutdown', err);
    onError?.(err);
  });
  asker.unref();
};

const requestWin32ExitUri = async (install: SteamInstall, log: Logger): Promise<void> => {
  const registeredExe = await readRegisteredSteamExe();
  if (registeredExe && !samePath(registeredExe, install.launcher.command)) {
    const asker = spawn(install.launcher.command, ['--', 'steam://exit'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
      env: cleanSpawnEnv(),
    });
    asker.on('error', () => requestShellExit(log));
    asker.unref();
    return;
  }
  requestShellExit(log);
};

const finishWin32WebHelpers = async (
  log: Logger,
  graceMs: number,
  signal?: AbortSignal,
): Promise<boolean> => {
  const helpersRunning = await isProcessRunning(STEAM_WEBHELPER_IMAGE);
  if (helpersRunning !== false) {
    const gone = await waitForSteamWebHelpersExit(graceMs, signal);
    if (signal?.aborted) return false;
    if (!gone) {
      await killSteamWebHelpers();
      const exited = await waitForSteamWebHelpersExit(1500, signal);
      if (signal?.aborted) return false;
      if (!exited) {
        log.warn(m(
          'Не удалось подтвердить, что процессы steamwebhelper.exe завершились',
          'Could not confirm that steamwebhelper.exe processes exited',
        ));
        return false;
      }
    }
  }
  return !signal?.aborted;
};

const shutdownWin32 = async (
  install: SteamInstall,
  log: Logger,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> => {
  if (signal?.aborted) return false;
  const initialPids = await listSteamPids();
  if (initialPids !== null && initialPids.length === 0) {
    // Steam is already closed; wait for/clean any lingering webhelpers without launching steam.exe.
    return finishWin32WebHelpers(log, 1500, signal);
  }

  // Graceful exit identical to "Exit Steam" in the tray (LogOff -> flush VDF -> Shutdown).
  log.info('[steam] requesting graceful Windows shutdown (-shutdown)');
  let shutdownSpawnFailed = false;
  requestShutdown(install, log, () => {
    shutdownSpawnFailed = true;
  });

  const start = Date.now();
  const deadline = start + timeoutMs;
  let exitUriSent = false;

  while (true) {
    if (signal?.aborted) return false;

    const pids = await listSteamPids();
    if (pids !== null && pids.length === 0) {
      return await finishWin32WebHelpers(log, 3000, signal) &&
        sleepAbortable(WIN32_POST_EXIT_SETTLE_MS, signal);
    }

    const now = Date.now();
    if (now >= deadline) break;

    // Secondary graceful channel (`steam://exit` via ExecCommandLine IPC, which also reaches
    // elevated Steam instances). Gate on ActiveProcess\pid matching a live steam.exe PID so we
    // don't cold-launch Steam if it is already finishing exit.
    if (!exitUriSent && (shutdownSpawnFailed || now - start >= WIN32_EXIT_URI_DELAY_MS)) {
      const activePid = await readActiveSteamPid();
      const shouldSendUri =
        shutdownSpawnFailed || (activePid !== null && pids !== null && pids.includes(activePid));
      if (shouldSendUri) {
        exitUriSent = true;
        log.info('[steam] requesting graceful Windows shutdown (steam://exit)');
        await requestWin32ExitUri(install, log);
      }
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    if (!(await sleepAbortable(Math.min(200, remaining), signal))) return false;
  }

  // Graceful shutdown timed out — fall back to force-terminating steam.exe.
  // Never kill steamwebhelper.exe while steam.exe stays alive (avoids "Tab Killed" on elevated Steam).
  log.warn('[steam] graceful shutdown timed out, falling back to taskkill');
  await killSteamMainProcess();
  const exited = await waitForSteamExit(5000, signal);
  if (!exited) return false;

  return await finishWin32WebHelpers(log, 3000, signal) &&
    sleepAbortable(WIN32_POST_EXIT_SETTLE_MS, signal);
};

const shutdownPosix = async (
  install: SteamInstall,
  log: Logger,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> => {
  const flatpak = install.layout.flavor === 'linux-flatpak';
  const steamDir = install.layout.steamDir;
  const getPids = () =>
    install.layout.flavor === 'darwin'
      ? darwinClientPids(steamDir, darwinAppBundleRoot(install.launcher.command))
      : linuxClientPids(steamDir);

  const running = flatpak ? flatpakRunning : async () => (await getPids()).length > 0;

  if (signal?.aborted) return false;
  if (!(await running())) return true;

  log.info('[steam] requesting graceful shutdown');
  requestShutdown(install, log);

  if (await waitUntilGone(running, timeoutMs)) return true;
  if (signal?.aborted) return false;

  if (flatpak) {
    await flatpakKill();
    return waitUntilGone(running, 5000);
  }

  signalPids(await getPids(), 'SIGTERM');
  if (await waitUntilGone(running, 5000)) return true;
  if (signal?.aborted) return false;

  signalPids(await getPids(), 'SIGKILL');
  return waitUntilGone(running, 3000);
};

export const shutdownSteam = async (
  install: SteamInstall,
  log: Logger = console,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<boolean> => {
  try {
    return await (install.layout.flavor === 'win32'
      ? shutdownWin32(install, log, timeoutMs, signal)
      : shutdownPosix(install, log, timeoutMs, signal));
  } catch (err) {
    log.warn('[steam] could not inspect Steam processes', err);
    return false;
  }
};

export const launchSteam = async (
  install: SteamInstall,
  target: string | null,
  log: Logger = console,
  extraArgs: readonly string[] = [],
): Promise<void> => {
  const isWin = install.layout.flavor === 'win32';
  const args = isWin
    ? [...install.launcher.args, ...extraArgs, ...(target ? ['--', target] : [])]
    : [...install.launcher.args, ...extraArgs, ...(target ? [target] : [])];
  const child = spawn(install.launcher.command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: !isWin,
    shell: false,
    env: cleanSpawnEnv(),
  });
  try {
    const startupGraceMs = install.layout.flavor === 'linux-flatpak' ? FLATPAK_STARTUP_GRACE_MS : 0;
    await waitForSpawn(child, startupGraceMs);
  } catch (err) {
    log.warn('[steam] launcher failed to start', err);
    throw err;
  }
};
