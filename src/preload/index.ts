import type {
  AccountCheckResult,
  AccountPinRequest,
  AccountPinResult,
  AddAuthenticatorStartResult,
  AppSettings,
  AuthorizedDeviceView,
  BulkImportOptions,
  BulkImportResult,
  CancelPendingAuthenticatorResult,
  CheckProgressEvent,
  ClipboardWriteOptions,
  PcRemoveResult,
  ConfirmationDetailsView,
  GuardCodeInfo,
  GuardCodesSnapshot,
  GuardEntryConfirmationsResult,
  GuardEntryView,
  GuardFetchError,
  GuardMafileExportResult,
  GuardPreviewInfo,
  GuardPromptReply,
  GuardPromptRequest,
  GuardRefreshProgressEvent,
  LoginOptions,
  LoginProgressEvent,
  LoginResult,
  MafileImportRequestItem,
  MafileImportResult,
  MafileSource,
  PcSteamAccountView,
  PendingLoginApprovalView,
  PickSteamDirResult,
  PickedMafileItem,
  RemoveAuthenticatorResult,
  SteamAccountInput,
  SteamAccountView,
  SteamStatus,
  SteamTimeSyncInfo,
  TransferChallengeResult,
  TwoFactorStatusView,
  WorkshopPreferenceRequest,
  WorkshopPreferenceResult,
} from '@shared/types';
import { contextBridge, ipcRenderer } from 'electron';
import type { UpdateState } from '@shared/updates';

const api = {
  pins: {
    set: (request: AccountPinRequest) => ipcRenderer.invoke('pins:set', request) as Promise<AccountPinResult>,
  },
  workshop: {
    setPreference: (request: WorkshopPreferenceRequest) =>
      ipcRenderer.invoke('workshop:set-preference', request) as Promise<WorkshopPreferenceResult>,
  },
  updates: {
    get: () => ipcRenderer.invoke('updates:get') as Promise<UpdateState>,
    check: () => ipcRenderer.invoke('updates:check') as Promise<void>,
    preference: (choice: 'later' | 'skip' | 'enable' | 'disable', version?: string) =>
      ipcRenderer.invoke('updates:preference', choice, version) as Promise<void>,
    download: (name: string) => ipcRenderer.invoke('updates:download', name) as Promise<void>,
    cancel: () => ipcRenderer.invoke('updates:cancel') as Promise<void>,
    install: () => ipcRenderer.invoke('updates:install') as Promise<void>,
    openRelease: () => ipcRenderer.invoke('updates:open-release') as Promise<void>,
    showFile: () => ipcRenderer.invoke('updates:show-file') as Promise<void>,
    onState: (callback: (state: UpdateState) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: UpdateState) => callback(state);
      ipcRenderer.on('updates:state', handler);
      return () => { ipcRenderer.removeListener('updates:state', handler); };
    },
  },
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
  copyText: (text: string, options?: number | ClipboardWriteOptions) =>
    ipcRenderer.invoke('app:copy-text', text, options) as Promise<void>,
  accounts: {
    list: () => ipcRenderer.invoke('accounts:list') as Promise<SteamAccountView[]>,
    upsert: (input: SteamAccountInput) =>
      ipcRenderer.invoke('accounts:upsert', input) as Promise<
        | { ok: true; account: SteamAccountView; linkedStandaloneGuard?: boolean; preservedOldGuardAsStandalone?: boolean }
        | { ok: false; error: string }
      >,
    bulkImport: (text: string, opts?: BulkImportOptions) =>
      ipcRenderer.invoke('accounts:bulk-import', text, opts) as Promise<BulkImportResult>,
    delete: (id: string, opts?: { keepGuard?: boolean }) =>
      ipcRenderer.invoke('accounts:delete', id, opts) as Promise<void>,
    guardCode: (id: string) =>
      ipcRenderer.invoke('accounts:guard-code', id) as Promise<GuardCodeInfo | null>,
  },
  guard: {
    list: () => ipcRenderer.invoke('guard:list') as Promise<GuardEntryView[]>,
    codesSnapshot: () => ipcRenderer.invoke('guard:codes-snapshot') as Promise<GuardCodesSnapshot>,
    syncTime: () => ipcRenderer.invoke('guard:sync-time') as Promise<SteamTimeSyncInfo>,
    onTimeSynced: (cb: (info: SteamTimeSyncInfo) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, info: SteamTimeSyncInfo) => cb(info);
      ipcRenderer.on('guard:time-synced', handler);
      return () => { ipcRenderer.removeListener('guard:time-synced', handler); };
    },
    preview: (input: string | MafileSource) => ipcRenderer.invoke('guard:preview', input) as Promise<GuardPreviewInfo>,
    discardFiles: (ids: string[]) => ipcRenderer.invoke('guard:discard-files', ids) as Promise<void>,
    pickFiles: (opts?: { multi?: boolean; scope?: number }) =>
      ipcRenderer.invoke('guard:pick-files', opts) as Promise<{
        canceled: boolean;
        files: PickedMafileItem[];
        errors: string[];
      }>,
    import: (items: MafileImportRequestItem[]) =>
      ipcRenderer.invoke('guard:import', items) as Promise<MafileImportResult>,
    exportOne: (entryId: string, includeSession = false) =>
      ipcRenderer.invoke('guard:export-one', { entryId, includeSession }) as Promise<{
        ok: boolean;
        canceled?: boolean;
        path?: string;
        error?: string;
      }>,
    findRecovery: (entryId: string) =>
      ipcRenderer.invoke('guard:find-recovery', entryId) as Promise<{
        recoveryToken: string;
        revocationCode: string | null;
        pendingFinalize: boolean;
      } | null>,
    exportRecovery: (recoveryToken: string) =>
      ipcRenderer.invoke('guard:export-recovery', recoveryToken) as Promise<GuardMafileExportResult>,
    retryRecoverySave: (recoveryToken: string) =>
      ipcRenderer.invoke('guard:retry-recovery-save', recoveryToken) as Promise<
        { ok: true; entryId: string } | { ok: false; error: string }
      >,
    exportAll: (includeSession = false) =>
      ipcRenderer.invoke('guard:export-all', { includeSession }) as Promise<{
        ok: boolean;
        canceled?: boolean;
        count?: number;
        dir?: string;
        error?: string;
      }>,
    revealSecret: (entryId: string, field: 'revocationCode' | 'uri') =>
      ipcRenderer.invoke('guard:reveal-secret', { entryId, field }) as Promise<string | null>,
    updateStandalone: (id: string, patch: { label?: string; note?: string }) =>
      ipcRenderer.invoke('guard:update-standalone', { id, ...patch }) as Promise<GuardEntryView | null>,
    promoteStandalone: (req: {
      id: string;
      login: string;
      secret: string;
      label?: string;
      note?: string;
    }) =>
      ipcRenderer.invoke('guard:promote-standalone', req) as Promise<
        { ok: true; account: SteamAccountView } | { ok: false; error: string }
      >,
    unlinkLocal: (entryId: string) =>
      ipcRenderer.invoke('guard:unlink-local', entryId) as Promise<void>,
    connectSessionPassword: (req: { entryId: string; login?: string; password: string }) =>
      ipcRenderer.invoke('guard:connect-session-password', req) as Promise<
        { ok: true; steamId: string; persisted: boolean } | { ok: false; error: string }
      >,
    cancelConnect: () => ipcRenderer.invoke('guard:cancel-connect') as Promise<void>,
    connectSessionToken: (entryId: string, token: string) =>
      ipcRenderer.invoke('guard:connect-session-token', { entryId, token }) as Promise<
        | { ok: true; steamId: string; platform: 'mobile' | 'web' | 'client'; persisted: boolean }
        | { ok: false; error: string }
      >,
    disconnectSession: (entryId: string) =>
      ipcRenderer.invoke('guard:disconnect-session', entryId) as Promise<void>,
    fetchConfirmations: (entryId: string) =>
      ipcRenderer.invoke(
        'guard:fetch-confirmations',
        entryId,
      ) as Promise<GuardEntryConfirmationsResult | null>,
    fetchAllConfirmations: () =>
      ipcRenderer.invoke('guard:fetch-all-confirmations') as Promise<{
        results: GuardEntryConfirmationsResult[];
        canceled: boolean;
      }>,
    cancelRefresh: () => ipcRenderer.invoke('guard:cancel-refresh') as Promise<void>,
    onRefreshProgress: (cb: (evt: GuardRefreshProgressEvent) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, evt: GuardRefreshProgressEvent) => cb(evt);
      ipcRenderer.on('guard:refresh-progress', handler);
      return () => {
        ipcRenderer.removeListener('guard:refresh-progress', handler);
      };
    },
    confirmationDetails: (entryId: string, confirmationId: string) =>
      ipcRenderer.invoke('guard:confirmation-details', { entryId, confirmationId }) as Promise<
        { ok: true; details: ConfirmationDetailsView } | { ok: false; error: string }
      >,
    respondConfirmation: (req: {
      entryId: string;
      id: string;
      nonce: string;
      op: 'allow' | 'cancel';
    }) =>
      ipcRenderer.invoke('guard:respond-confirmation', req) as Promise<
        { ok: true } | { ok: false; error: string }
      >,
    respondConfirmationsBatch: (req: {
      entryId: string;
      items: Array<{ id: string; nonce: string }>;
      op: 'allow' | 'cancel';
    }) =>
      ipcRenderer.invoke('guard:respond-confirmations-batch', req) as Promise<
        { ok: true; processed: number } | { ok: false; processed: number; error: string }
      >,
    inspectQr: (entryId: string, qrUrl: string) =>
      ipcRenderer.invoke('guard:inspect-qr', { entryId, qrUrl }) as Promise<
        | { ok: true; session: PendingLoginApprovalView }
        | { ok: false; error: string; errorCode?: GuardFetchError['code'] }
      >,
    respondLoginApproval: (req: {
      entryId: string;
      clientId: string;
      version?: number;
      approve: boolean;
      persist?: boolean;
    }) =>
      ipcRenderer.invoke('guard:respond-login-approval', req) as Promise<
        { ok: true } | { ok: false; error: string }
      >,
    devices: (entryId: string) =>
      ipcRenderer.invoke('guard:devices', entryId) as Promise<
        { ok: true; devices: AuthorizedDeviceView[] } | { ok: false; error: GuardFetchError }
      >,
    revokeDevice: (entryId: string, tokenId: string, action: 'logout' | 'permanent', isCurrent?: boolean) =>
      ipcRenderer.invoke('guard:revoke-device', { entryId, tokenId, action, isCurrent }) as Promise<
        { ok: true } | { ok: false; error: string }
      >,
    status: (entryId: string) =>
      ipcRenderer.invoke('guard:status', entryId) as Promise<
        { ok: true; status: TwoFactorStatusView } | { ok: false; error: GuardFetchError }
      >,
    lifecycleAddStart: (entryId: string) =>
      ipcRenderer.invoke('guard:lifecycle-add-start', entryId) as Promise<AddAuthenticatorStartResult>,
    lifecycleSendEmail: (entryId: string) =>
      ipcRenderer.invoke('guard:lifecycle-send-email', entryId) as Promise<
        { ok: true } | { ok: false; error: string }
      >,
    lifecycleAddFinalize: (req: {
      entryId: string;
      activationCode: string;
      validateSmsCode?: boolean;
    }) =>
      ipcRenderer.invoke('guard:lifecycle-add-finalize', req) as Promise<
        { ok: true } | { ok: false; error: string; statusCode?: number }
      >,
    lifecycleAddCancelPending: (entryId: string, opts?: { force?: boolean }) =>
      ipcRenderer.invoke('guard:lifecycle-add-cancel-pending', { entryId, force: opts?.force }) as
        Promise<CancelPendingAuthenticatorResult>,
    lifecycleRemoveRcode: (req: {
      entryId: string;
      revocationCode?: string;
      useStoredRevocationCode?: boolean;
      targetScheme: 'email' | 'none';
      removeAllCookies: boolean;
    }) =>
      ipcRenderer.invoke('guard:lifecycle-remove-rcode', req) as Promise<RemoveAuthenticatorResult>,
    lifecycleChallengeStart: (entryId: string) =>
      ipcRenderer.invoke('guard:lifecycle-challenge-start', entryId) as Promise<
        { ok: true } | { ok: false; error: string; errorCode?: GuardFetchError['code'] }
      >,
    lifecycleChallengeContinue: (req: {
      entryId: string;
      smsCode: string;
      generateNewToken: boolean;
    }) =>
      ipcRenderer.invoke(
        'guard:lifecycle-challenge-continue',
        req,
      ) as Promise<TransferChallengeResult>,
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get') as Promise<AppSettings>,
    update: (patch: Partial<AppSettings>) =>
      ipcRenderer.invoke('settings:update', patch) as Promise<AppSettings>,
  },
  pc: {
    list: () => ipcRenderer.invoke('pc:list') as Promise<PcSteamAccountView[]>,
    login: (steamId: string, login: string, options?: LoginOptions) =>
      ipcRenderer.invoke('pc:login', { steamId, login }, options) as Promise<LoginResult>,
    remove: (steamId: string, login: string) =>
      ipcRenderer.invoke('pc:remove', { steamId, login }) as Promise<PcRemoveResult>,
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
    login: (accountId: string, options?: LoginOptions) =>
      ipcRenderer.invoke('steam:login', accountId, options) as Promise<LoginResult>,
    cancelLogin: () => ipcRenderer.invoke('steam:cancel-login') as Promise<void>,
    replyGuard: (reply: GuardPromptReply | string | null) =>
      ipcRenderer.invoke('steam:guard-reply', reply) as Promise<void>,
    onGuardPromptDismiss: (cb: (requestId: string) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, requestId: string) => cb(requestId);
      ipcRenderer.on('steam:guard-prompt-dismiss', handler);
      return () => { ipcRenderer.removeListener('steam:guard-prompt-dismiss', handler); };
    },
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
