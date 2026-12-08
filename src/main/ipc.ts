import { type BrowserWindow, type IpcMainInvokeEvent, ipcMain } from 'electron';
import { m } from './i18n';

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
      return handle(event, ...args);
    });
  };
