import { type BrowserWindow, type IpcMainInvokeEvent, ipcMain } from 'electron';
import { m } from './i18n';

let activeRequests = 0;
let installing = false;

export function reserveUpdateShutdown() {
  if (activeRequests || installing) return null;
  installing = true;
  return () => { installing = false; };
}

export const mainWindowIpcHandler = (getWindow: () => BrowserWindow | null) =>
  <Args extends unknown[], Result>(
    channel: string,
    handle: (event: IpcMainInvokeEvent, ...args: Args) => Result,
  ): void => {
    ipcMain.handle(channel, (event, ...args: Args) => {
      const window = getWindow();
      if (!window || window.isDestroyed() || event.sender !== window.webContents ||
          !event.senderFrame || event.senderFrame !== window.webContents.mainFrame) {
        throw new Error(m('Недопустимый источник IPC-запроса', 'Unauthorized IPC sender'));
      }
      if (channel.startsWith('updates:')) return handle(event, ...args);
      if (installing) throw new Error(m('SteamDock завершает работу для обновления', 'SteamDock is closing for an update'));
      activeRequests++;
      try {
        const result = handle(event, ...args);
        if (result instanceof Promise) return result.finally(() => { activeRequests--; });
        activeRequests--;
        return result;
      } catch (error) {
        activeRequests--;
        throw error;
      }
    });
  };
