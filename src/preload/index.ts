import type {
  AccountCheckResult,
  AppSettings,
  BulkImportResult,
  CheckProgressEvent,
  GuardCodeInfo,
  GuardPromptRequest,
  LoginProgressEvent,
  LoginResult,
  PcSteamAccountView,
  PickSteamDirResult,
  SteamAccountInput,
  SteamAccountView,
  SteamStatus,
} from '@shared/types';
import { contextBridge, ipcRenderer } from 'electron';

const api = {
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize') as Promise<void>,
    toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize') as Promise<boolean>,
    close: () => ipcRenderer.invoke('window:close') as Promise<void>,
    isMaximized: () => ipcRenderer.invoke('window:is-maximized') as Promise<boolean>,
    onMaximizedChanged: (cb: (maximized: boolean) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, val: boolean) => cb(val);
      ipcRenderer.on('window:maximized-changed', handler);
      return () => {
        ipcRenderer.removeListener('window:maximized-changed', handler);
      };
    },
  },
  copyText: (text: string) => ipcRenderer.invoke('app:copy-text', text) as Promise<void>,
  accounts: {
    list: () => ipcRenderer.invoke('accounts:list') as Promise<SteamAccountView[]>,
    upsert: (input: SteamAccountInput) =>
      ipcRenderer.invoke('accounts:upsert', input) as Promise<
        { ok: true; account: SteamAccountView } | { ok: false; error: string }
      >,
    bulkImport: (text: string) =>
      ipcRenderer.invoke('accounts:bulk-import', text) as Promise<BulkImportResult>,
    delete: (id: string) => ipcRenderer.invoke('accounts:delete', id) as Promise<void>,
    guardCode: (id: string) =>
      ipcRenderer.invoke('accounts:guard-code', id) as Promise<GuardCodeInfo | null>,
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get') as Promise<AppSettings>,
    update: (patch: Partial<AppSettings>) =>
      ipcRenderer.invoke('settings:update', patch) as Promise<AppSettings>,
  },
  pc: {
    list: () => ipcRenderer.invoke('pc:list') as Promise<PcSteamAccountView[]>,
    login: (steamId: string, login: string) =>
      ipcRenderer.invoke('pc:login', { steamId, login }) as Promise<LoginResult>,
    remove: (steamId: string, login: string) =>
      ipcRenderer.invoke('pc:remove', { steamId, login }) as Promise<{
        ok: boolean;
        error?: string;
      }>,
    check: (steamId: string, login: string) =>
      ipcRenderer.invoke('pc:check', { steamId, login }) as Promise<AccountCheckResult>,
    checkAll: () =>
      ipcRenderer.invoke('pc:check-all') as Promise<{
        checked: number;
        total: number;
        canceled: boolean;
      }>,
  },
  steam: {
    status: () => ipcRenderer.invoke('steam:status') as Promise<SteamStatus>,
    pickDir: () => ipcRenderer.invoke('steam:pick-dir') as Promise<PickSteamDirResult>,
    removeSavedDir: (dir: string) =>
      ipcRenderer.invoke('steam:remove-saved-dir', dir) as Promise<AppSettings>,
    clearSession: () =>
      ipcRenderer.invoke('steam:clear-session') as Promise<{ ok: boolean; message?: string }>,
    checkAccount: (accountId: string) =>
      ipcRenderer.invoke('steam:check-account', accountId) as Promise<AccountCheckResult | null>,
    checkAll: (accountIds?: string[]) =>
      ipcRenderer.invoke('steam:check-all', accountIds) as Promise<{
        checked: number;
        total: number;
        canceled: boolean;
      }>,
    cancelCheck: () => ipcRenderer.invoke('steam:cancel-check') as Promise<void>,
    onCheckProgress: (cb: (evt: CheckProgressEvent) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, evt: CheckProgressEvent) => cb(evt);
      ipcRenderer.on('steam:check-progress', handler);
      return () => {
        ipcRenderer.removeListener('steam:check-progress', handler);
      };
    },
    login: (accountId: string) => ipcRenderer.invoke('steam:login', accountId) as Promise<LoginResult>,
    cancelLogin: () => ipcRenderer.invoke('steam:cancel-login') as Promise<void>,
    replyGuard: (code: string | null) =>
      ipcRenderer.invoke('steam:guard-reply', code) as Promise<void>,
    onLoginProgress: (cb: (evt: LoginProgressEvent) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, evt: LoginProgressEvent) => cb(evt);
      ipcRenderer.on('steam:login-progress', handler);
      return () => {
        ipcRenderer.removeListener('steam:login-progress', handler);
      };
    },
    onGuardPrompt: (cb: (req: GuardPromptRequest) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, req: GuardPromptRequest) => cb(req);
      ipcRenderer.on('steam:guard-prompt', handler);
      return () => {
        ipcRenderer.removeListener('steam:guard-prompt', handler);
      };
    },
  },
};

export type SteamDockApi = typeof api;

contextBridge.exposeInMainWorld('steamDock', api);
