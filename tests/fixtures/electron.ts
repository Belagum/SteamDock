import { join } from 'node:path';

export const app = {
  getLocale: () => 'en-US',
  getPath: () => {
    const testDir = process.env.STEAMDOCK_TEST_DIR;
    if (!testDir) throw new Error('Tests must run through tests/run.mjs');
    return join(testDir, `vault-${process.pid}`);
  },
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
