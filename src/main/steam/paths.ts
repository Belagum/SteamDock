import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  type SteamLayout,
  darwinLayout,
  linuxFlatpakLayout,
  linuxNativeLayout,
  win32Layout,
} from './layout';
import { resolveWin32SystemExe } from './processes';

const execFileAsync = promisify(execFile);

export interface SteamLauncher {
  command: string;
  args: readonly string[];
}

export interface SteamInstall {
  layout: SteamLayout;
  launcher: SteamLauncher;
}

/** Resolves actual filesystem casing on Windows (`c:\program files...` -> `C:\Program Files...`). */
export const normalizeSteamDir = (dir: string): string => {
  const cleaned = dir.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return cleaned;
  const slashFixed = process.platform === 'win32' ? cleaned.replace(/\//g, '\\') : cleaned;
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(slashFixed)
      : realpathSync(slashFixed);
  } catch {
    if (process.platform === 'win32' && /^[a-z]:/.test(slashFixed)) {
      return slashFixed[0]!.toUpperCase() + slashFixed.slice(1);
    }
    return slashFixed;
  }
};

export const samePath = (a: string, b: string): boolean =>
  process.platform === 'win32'
    ? a.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() ===
      b.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
    : a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

export const isValidSteamDir = (dir: string): boolean => {
  if (!dir) return false;
  const cleaned = process.platform === 'win32' ? dir.replace(/\//g, '\\') : dir;
  if (process.platform === 'win32') return existsSync(join(cleaned, 'Steam.exe'));
  if (process.platform === 'darwin') {
    return existsSync(join(cleaned, 'config')) || existsSync(join(cleaned, 'registry.vdf'));
  }
  return existsSync(join(cleaned, 'steam.sh')) || existsSync(join(cleaned, 'config'));
};

const queryRegistryValue = async (
  name: string,
  subKey = 'HKCU\\Software\\Valve\\Steam',
): Promise<string | null> => {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync(
      resolveWin32SystemExe('reg.exe'),
      ['query', subKey, '/v', name],
      { windowsHide: true },
    );
    const re = new RegExp(`\\b${name}\\s+REG_\\w+\\s+(.+)`, 'i');
    const match = stdout.match(re);
    const raw = match?.[1]?.trim();
    return raw || null;
  } catch {
    return null;
  }
};

export const readActiveSteamUser = async (): Promise<string | null> => {
  const user = await queryRegistryValue('AutoLoginUser');
  return user && user.trim().length > 0 ? user.trim() : null;
};

export const readActiveSteamPid = async (): Promise<number | null> => {
  const raw = await queryRegistryValue('pid', 'HKCU\\Software\\Valve\\Steam\\ActiveProcess');
  if (!raw) return null;
  const parsed = raw.toLowerCase().startsWith('0x')
    ? Number.parseInt(raw.slice(2), 16)
    : Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

export const readRegisteredSteamExe = async (): Promise<string | null> => {
  const raw = await queryRegistryValue('SteamExe');
  return raw ? normalizeSteamDir(raw) : null;
};

const win32InstallFromDir = (steamDir: string): SteamInstall | null => {
  const normalized = normalizeSteamDir(steamDir);
  const exeLower = join(normalized, 'steam.exe');
  const exeCap = join(normalized, 'Steam.exe');
  const steamExe = existsSync(exeLower) ? exeLower : existsSync(exeCap) ? exeCap : null;
  if (!steamExe) return null;
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return {
    layout: win32Layout(normalized, localAppData),
    launcher: { command: steamExe, args: [] },
  };
};

const WIN32_COMMON_CANDIDATES = [
  'C:\\Program Files (x86)\\Steam',
  'C:\\Program Files\\Steam',
  'C:\\Steam',
  'D:\\Steam',
  'D:\\Program Files (x86)\\Steam',
  'D:\\Games\\Steam',
  'E:\\Steam',
  'E:\\Games\\Steam',
];

export const discoverSteamPaths = async (): Promise<string[]> => {
  const found: string[] = [];
  const pushIfValid = (dir: string | null) => {
    if (!dir || !isValidSteamDir(dir)) return;
    const norm = normalizeSteamDir(dir);
    if (!found.some((existing) => samePath(existing, norm))) {
      found.push(norm);
    }
  };

  if (process.platform === 'win32') {
    pushIfValid(await queryRegistryValue('SteamPath'));
    for (const c of WIN32_COMMON_CANDIDATES) pushIfValid(c);
  } else if (process.platform === 'linux') {
    const home = homedir();
    const dataHome = process.env.XDG_DATA_HOME || join(home, '.local', 'share');
    for (const c of [
      join(dataHome, 'Steam'),
      join(home, '.steam', 'steam'),
      join(home, '.steam', 'root'),
      join(home, '.steam', 'debian-installation'),
    ]) {
      pushIfValid(c);
    }
  } else if (process.platform === 'darwin') {
    pushIfValid(join(homedir(), 'Library', 'Application Support', 'Steam'));
  }

  return found;
};

const findWin32 = async (customPath?: string | null): Promise<SteamInstall | null> => {
  if (customPath) {
    const custom = win32InstallFromDir(customPath);
    if (custom) return custom;
    return null;
  }
  const fromReg = await queryRegistryValue('SteamPath');
  if (fromReg) {
    const found = win32InstallFromDir(fromReg);
    if (found) return found;
  }
  for (const fallback of WIN32_COMMON_CANDIDATES) {
    const found = win32InstallFromDir(fallback);
    if (found) return found;
  }
  return null;
};

const LINUX_BINARY_DIRS = ['/usr/bin', '/usr/games', '/usr/local/bin'];
const FLATPAK_BINARIES = ['/usr/bin/flatpak', '/usr/local/bin/flatpak'];

const findOnPath = (name: string, env: NodeJS.ProcessEnv): string | null => {
  const dirs = [...LINUX_BINARY_DIRS, ...(env.PATH ?? '').split(':').filter((d) => d !== '')];
  for (const dir of dirs) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
};

const findLinuxInstall = (customPath?: string | null): SteamInstall | null => {
  const home = homedir();
  const dataHome = process.env.XDG_DATA_HOME || join(home, '.local', 'share');
  const candidates = customPath
    ? [customPath]
    : [
        join(dataHome, 'Steam'),
        join(home, '.steam', 'steam'),
        join(home, '.steam', 'root'),
        join(home, '.steam', 'debian-installation'),
      ];
  const native = candidates.find(isValidSteamDir);
  if (native) {
    const command = findOnPath('steam', process.env);
    if (command) {
      return {
        layout: linuxNativeLayout(normalizeSteamDir(native), home),
        launcher: { command, args: [] },
      };
    }
  }
  if (!customPath) {
    const flatpakHome = join(home, '.var', 'app', 'com.valvesoftware.Steam');
    if (isValidSteamDir(join(flatpakHome, 'data', 'Steam'))) {
      const command = FLATPAK_BINARIES.find((p) => existsSync(p));
      if (command) {
        return {
          layout: linuxFlatpakLayout(flatpakHome),
          launcher: { command, args: ['run', 'com.valvesoftware.Steam'] },
        };
      }
    }
  }
  return null;
};

const findDarwinInstall = (customPath?: string | null): SteamInstall | null => {
  const home = homedir();
  const steamDir = customPath || join(home, 'Library', 'Application Support', 'Steam');
  if (!isValidSteamDir(steamDir)) return null;
  const binaries = [
    '/Applications/Steam.app/Contents/MacOS/Steam',
    join(home, 'Applications', 'Steam.app', 'Contents', 'MacOS', 'Steam'),
  ];
  const command = binaries.find((p) => existsSync(p));
  if (!command) return null;
  return { layout: darwinLayout(normalizeSteamDir(steamDir)), launcher: { command, args: [] } };
};

export const findSteamInstall = async (customPath?: string | null): Promise<SteamInstall | null> => {
  if (process.platform === 'win32') return findWin32(customPath);
  if (process.platform === 'linux') return findLinuxInstall(customPath);
  if (process.platform === 'darwin') return findDarwinInstall(customPath);
  return null;
};
