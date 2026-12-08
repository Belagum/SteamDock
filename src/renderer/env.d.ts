import type { SteamDockApi } from '../preload/index';

declare global {
  interface Window {
    steamDock: SteamDockApi;
  }
}
