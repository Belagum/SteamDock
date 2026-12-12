import { EventEmitter } from 'node:events';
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

export class BrowserWindow extends EventEmitter {
  static current: BrowserWindow;

  constructor() {
    super();
    BrowserWindow.current = this;
  }

  webContents = Object.assign(new EventEmitter(), {
    mainFrame: {},
    setWindowOpenHandler: (_handler: unknown) => {},
    send: (_name: string, ..._args: unknown[]) => {},
  });
  isDestroyed() { return false; }
  async loadFile(_path: string) {}
  async loadURL(_url: string) {}
}

type PermissionRequest = (contents: unknown, permission: string, respond: (granted: boolean) => void) => void;
type PermissionCheck = (contents: unknown, permission: string) => boolean;

export const session = {
  defaultSession: {
    permissionRequest: undefined as PermissionRequest | undefined,
    permissionCheck: undefined as PermissionCheck | undefined,
    setPermissionRequestHandler(handler: PermissionRequest) {
      this.permissionRequest = handler;
    },
    setPermissionCheckHandler(handler: PermissionCheck) {
      this.permissionCheck = handler;
    },
  },
};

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
