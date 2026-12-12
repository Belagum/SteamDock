import { join } from 'node:path';

export const app = {
  getLocale: () => 'en-US',
  getVersion: () => '1.0.0',
  isPackaged: false,
  requestSingleInstanceLock: () => true,
  setAppUserModelId: (_id: string) => {},
  whenReady: async () => {},
  on: (_name: string, _listener: unknown) => {},
  getPath: () => {
    const testDir = process.env.STEAMDOCK_TEST_DIR;
    if (!testDir) throw new Error('Tests must run through tests/run.mjs');
    return join(testDir, `vault-${process.pid}`);
  },
};

export class BrowserWindow {
  static current: BrowserWindow;

  constructor() { BrowserWindow.current = this; }

  webContents = {
    mainFrame: {},
    on: (_name: string, _listener: unknown) => {},
    setWindowOpenHandler: (_handler: unknown) => {},
    send: (_name: string, ..._args: unknown[]) => {},
  };
  on(_name: string, _listener: unknown) {}
  isDestroyed() { return false; }
  async loadFile(_path: string) {}
  async loadURL(_url: string) {}
}

export const clipboard = {
  readText: async () => '',
  writeText: async (_value: string) => {},
  clear: () => {},
};

export const safeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'test-keyring',
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString(),
};

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;
export const handlers = new Map<string, IpcHandler>();
export const ipcMain = {
  handle: (channel: string, handler: IpcHandler) => handlers.set(channel, handler),
};

export const dialog = {
  showOpenDialog: async (): Promise<{ canceled: boolean; filePaths: string[] }> => ({
    canceled: true, filePaths: [],
  }),
  showSaveDialog: async (): Promise<{ canceled: boolean; filePath?: string }> => ({
    canceled: true,
  }),
};

export const shell = {
  openExternal: async (_url: string) => {},
  showItemInFolder: (_path: string) => {},
};
