import { killProcesses, listProcessPids, waitForExit } from './processes';

export const STEAM_IMAGE = 'steam.exe';
export const STEAM_WEBHELPER_IMAGE = 'steamwebhelper.exe';

export const listSteamPids = (): Promise<number[] | null> => listProcessPids(STEAM_IMAGE);

export const killSteamMainProcess = (): Promise<void> => killProcesses([STEAM_IMAGE], true);

export const killSteamWebHelpers = (): Promise<void> => killProcesses([STEAM_WEBHELPER_IMAGE]);

export const killSteamProcesses = async (): Promise<void> => {
  await killSteamMainProcess();
  const remaining = await listSteamPids();
  if (remaining !== null && remaining.length === 0) {
    await killSteamWebHelpers();
  }
};

export const waitForSteamExit = (timeoutMs = 5000, signal?: AbortSignal): Promise<boolean> =>
  waitForExit(STEAM_IMAGE, timeoutMs, signal);

export const waitForSteamWebHelpersExit = (
  timeoutMs = 3000,
  signal?: AbortSignal,
): Promise<boolean> => waitForExit(STEAM_WEBHELPER_IMAGE, timeoutMs, signal);
