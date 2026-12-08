import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const resolveWin32SystemExe = (name: string): string => {
  if (process.platform !== 'win32') return name;
  const root = process.env.SystemRoot || process.env.WINDIR;
  if (!root) return name;
  const full = join(root, 'System32', name);
  return existsSync(full) ? full : name;
};

export const sleepAbortable = (ms: number, signal?: AbortSignal): Promise<boolean> => {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

/**
 * Returns PIDs matching `imageName` via `tasklist /FO CSV /NH` (locale-independent).
 * Returns `null` if `tasklist` itself failed so callers don't mistake an error for exit.
 */
export const listProcessPids = async (imageName: string): Promise<number[] | null> => {
  if (process.platform !== 'win32') return [];
  const needle = imageName.toLowerCase();
  try {
    const { stdout } = await execFileAsync(
      resolveWin32SystemExe('tasklist.exe'),
      ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH'],
      { windowsHide: true },
    );
    const pids: number[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('"')) continue;
      const match = line.match(/^"([^"]+)","(\d+)"/);
      if (match && match[1]!.toLowerCase() === needle) {
        pids.push(Number(match[2]));
      }
    }
    return pids;
  } catch {
    return null;
  }
};

export const isProcessRunning = async (imageName: string): Promise<boolean | null> => {
  const pids = await listProcessPids(imageName);
  return pids === null ? null : pids.length > 0;
};

// Force-kill a list of Windows image names (e.g. ['steam.exe', 'steamwebhelper.exe']).
// When `killTree` is true, passes `/T` so child processes exit with the parent.
export const killProcesses = async (
  imageNames: readonly string[],
  killTree = false,
): Promise<void> => {
  if (process.platform !== 'win32') return;
  const taskkill = resolveWin32SystemExe('taskkill.exe');
  for (const name of imageNames) {
    try {
      const args = killTree ? ['/F', '/T', '/IM', name] : ['/F', '/IM', name];
      await execFileAsync(taskkill, args, { windowsHide: true });
    } catch {
      // Process not running or access denied — callers verify actual exit via waitForExit.
    }
  }
};

/**
 * Polls `tasklist` for `imageName` until no instances remain or `timeoutMs` elapses.
 * Returns `true` only when confirmed absent; `false` on timeout, abort, or query failure.
 */
export const waitForExit = async (
  imageName: string,
  timeoutMs = 5000,
  signal?: AbortSignal,
  pollMs = 200,
): Promise<boolean> => {
  if (process.platform !== 'win32') return true;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (signal?.aborted) return false;
    const pids = await listProcessPids(imageName);
    if (pids !== null && pids.length === 0) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    if (!(await sleepAbortable(Math.min(pollMs, remaining), signal))) return false;
  }
};
