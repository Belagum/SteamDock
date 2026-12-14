import { readdir, readlink } from 'node:fs/promises';

// SteamDock identifies the Steam client on Linux by its running executable.
// Processes that have exited or whose executable is unreadable are skipped.
interface LinuxProcess {
  pid: number;
  exe: string;
}

const readProcess = async (pid: number): Promise<LinuxProcess | null> => {
  try {
    const exe = await readlink(`/proc/${pid}/exe`);
    return { pid, exe: exe.replace(/ \(deleted\)$/, '') };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH' || code === 'EACCES' || code === 'EPERM') return null;
    throw err;
  }
};

const listLinuxProcesses = async (): Promise<LinuxProcess[]> => {
  const entries = await readdir('/proc');
  const pids = entries.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
  const found = await Promise.all(pids.map(readProcess));
  return found.filter((proc): proc is LinuxProcess => proc !== null);
};

export const findLinuxPids = async (match: (proc: LinuxProcess) => boolean): Promise<number[]> => {
  const procs = await listLinuxProcesses();
  return procs.filter(match).map((proc) => proc.pid);
};

/** Sends `signal` to each pid, ignoring processes that already exited. */
export const signalPids = (pids: readonly number[], signal: NodeJS.Signals): void => {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {}
  }
};

/** Resolves once `stillRunning()` reports false, or `timeoutMs` elapses. */
export const waitUntilGone = async (
  stillRunning: () => Promise<boolean> | boolean,
  timeoutMs: number,
  pollMs = 250,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!(await stillRunning())) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
};
