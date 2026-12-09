import { darwinLayout } from '../../src/main/steam/layout';
import type { SteamInstall } from '../../src/main/steam/paths';

// Keep real VDF transactions inside the test directory and replace native process calls.
export const findSteamInstall = async (directory: string | null): Promise<SteamInstall | null> =>
  directory ? { layout: darwinLayout(directory), launcher: { command: 'steam-test', args: [] } } : null;

export const steamProcessCalls: string[] = [];
export const steamProcessHooks = { afterShutdown: async () => {} };

export const shutdownSteam = async (): Promise<boolean> => {
  steamProcessCalls.push('shutdown');
  await steamProcessHooks.afterShutdown();
  return true;
};

export const launchSteam = async (): Promise<void> => {
  steamProcessCalls.push('launch');
};
