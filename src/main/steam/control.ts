import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { sep } from 'node:path';
import { promisify } from 'node:util';
import type { SteamInstall } from './paths';
import { findDarwinPids } from './proc-darwin';
import { findLinuxPids, signalPids, waitUntilGone } from './proc-linux';
import { killSteamProcesses, waitForSteamExit } from './process';
import { cleanSpawnEnv } from './spawn-env';

const execFileAsync = promisify(execFile);
const FLATPAK_APP = 'com.valvesoftware.Steam';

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
  try {
    const { stdout } = await execFileAsync('flatpak', ['ps', '--columns=application']);
    return stdout.split('\n').some((line) => line.trim() === FLATPAK_APP);
  } catch {
    return false;
  }
};

const flatpakKill = async (): Promise<void> => {
  await execFileAsync('flatpak', ['kill', FLATPAK_APP]).catch(() => {});
};

const requestShutdown = (install: SteamInstall, log: Logger): void => {
  const asker = spawn(install.launcher.command, [...install.launcher.args, '-shutdown'], {
    detached: true,
    stdio: 'ignore',
    env: cleanSpawnEnv(),
  });
  asker.on('error', (err) => log.warn('[steam] could not run the launcher for -shutdown', err));
  asker.unref();
};

const shutdownPosix = async (
  install: SteamInstall,
  log: Logger,
  timeoutMs: number,
): Promise<boolean> => {
  const flatpak = install.layout.flavor === 'linux-flatpak';
  const steamDir = install.layout.steamDir;
  const getPids = () =>
    install.layout.flavor === 'darwin'
      ? darwinClientPids(steamDir, darwinAppBundleRoot(install.launcher.command))
      : linuxClientPids(steamDir);

  const running = flatpak ? flatpakRunning : async () => (await getPids()).length > 0;

  if (!(await running())) return true;

  log.info('[steam] requesting graceful shutdown');
  requestShutdown(install, log);

  if (await waitUntilGone(running, timeoutMs)) return true;

  if (flatpak) {
    await flatpakKill();
    return waitUntilGone(running, 5000);
  }

  signalPids(await getPids(), 'SIGTERM');
  if (await waitUntilGone(running, 5000)) return true;

  signalPids(await getPids(), 'SIGKILL');
  return waitUntilGone(running, 3000);
};

export const shutdownSteam = async (
  install: SteamInstall,
  log: Logger = console,
  timeoutMs = 20_000,
): Promise<boolean> => {
  if (install.layout.flavor === 'win32') {
    await killSteamProcesses();
    await waitForSteamExit(5000);
    return true;
  }
  return shutdownPosix(install, log, timeoutMs);
};

export const launchSteam = (
  install: SteamInstall,
  target: string | null,
  log: Logger = console,
  extraArgs: readonly string[] = [],
): ChildProcess => {
  const args = [...install.launcher.args, ...extraArgs, ...(target ? [target] : [])];
  const child = spawn(install.launcher.command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: false,
    env: cleanSpawnEnv(),
  });
  child.on('error', (err) => log.warn('[steam] launcher failed to start', err));
  child.unref();
  return child;
};
