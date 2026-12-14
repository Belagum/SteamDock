import { darwinLayout } from '../../src/main/steam/layout';
import type { SteamInstall } from '../../src/main/steam/paths';

// Keep real VDF transactions inside the test directory and replace native process calls.
export const findSteamInstall = async (directory: string | null): Promise<SteamInstall | null> =>
  directory ? { layout: darwinLayout(directory), launcher: { command: 'steam-test', args: [] } } : null;

export const steamProcessCalls: string[] = [];
export const steamLaunches: { target: string | null; args: readonly string[] }[] = [];
export const steamProcessHooks = {
  afterShutdown: async () => true,
  beforeLaunch: async () => {},
};

export const shutdownSteam = async (): Promise<boolean> => {
  steamProcessCalls.push('shutdown');
  return steamProcessHooks.afterShutdown();
};

export const launchSteam = async (
  _install: SteamInstall,
  target: string | null,
  _log = console,
  args: readonly string[] = [],
): Promise<void> => {
  steamProcessCalls.push('launch');
  steamLaunches.push({ target, args });
  await steamProcessHooks.beforeLaunch();
};
