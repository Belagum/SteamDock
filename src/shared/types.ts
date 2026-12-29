export type SteamAuthKind = 'token' | 'password';

export type AppLanguage = 'en' | 'ru';

export type CooldownSource = 'gc' | 'gc-penalty' | 'gcpd';

export interface CooldownInfo {
  /** Unix ms timestamp when the temporary ban/cooldown expires. */
  expiresAt: number;
  /** Remaining seconds measured at check time. */
  remainingSeconds: number;
  /** Raw CS2 GC penalty_reason enum value (null if discovered only via GCPD). */
  reasonCode: number | null;
  /** Human-readable Russian label for the cooldown. */
  reasonLabel: string;
  /** True when flagged as VAC Live / irregular gameplay (`cheating_penalty_level > 0` or VacNet reason). */
  isVacLive: boolean;
  /** True for non-punitive 20h calibration cooldown after 2 wins. */
  isCalibration: boolean;
  /** GC cheating_penalty_level from ServerNotificationForUserPenalty (VAC Live escalation tier). */
  cheatingPenaltyLevel: number;
  /** GCPD competitive cooldown level (if available). */
  cooldownLevel: number;
  /** Where the cooldown was detected. */
  sources: CooldownSource[];
}

export interface AccountCheckResult {
  checkedAt: number;
  status:
    | 'ok'
    | 'token_expired'
    | 'invalid_session'
    | 'needs_guard'
    | 'bad_credentials'
    | 'rate_limited'
    | 'error';
  error?: string;
  nickname: string | null;
  steamId: string | null;
  /** Active temporary matchmaking / VAC Live cooldown in CS2. */
  cooldown: CooldownInfo | null;
  /** Global voice/text communication cooldown (mute) in CS2. */
  communicationCooldown: boolean;
  /** Permanent VAC / Game ban specifically inside CS2 (from CS2 GC or Steam CM appid 730). */
  cs2Banned: boolean;
  /** Raw CS2 GC `vac_banned` field (0 = clean, 1 = VAC, 2 = Game/Overwatch ban). */
  gcVacCode: number;
  /** Permanent VAC ban anywhere on the Steam account. */
  vacBanned: boolean;
  vacBanAppIds: number[];
  /** Permanent game ban reported on Steam profile (may be CS2 or another game). */
  gameBanned: boolean;
  /** Community ban or account lock (KT). */
  communityBanned: boolean;
  accountLocked: boolean;
  limited: boolean | null;
  /** Trade ban state from Steam profile XML (e.g. 'banned', 'probation'). */
  tradeBanState: string | null;
  /** Exact CS2 temporary trade ban expiration (unix ms) from GC metadata. */
  tradeBanExpiresAt: number | null;
  /** CS2 Prime status (`elevated_state > 0`). */
  prime: boolean | null;
  /** CS2 private profile rank (1-40). */
  cs2Level: number | null;
  /** Diagnostic flags showing which sources answered. */
  gcOk: boolean;
  gcpdOk: boolean;
}

export type AccountPinKey = `steam:${string}` | `vault:${string}` | `guard:${string}`;

export type AccountPinRequest = {
  id: string;
  expectedKey: AccountPinKey;
  pinned: boolean;
} & (
  | { source: 'vault' | 'guard'; expectedLogin: string }
  | { source: 'pc' }
);

export type AccountPinResult =
  | { ok: true; pinKey: AccountPinKey; pinnedAt: number | null }
  | { ok: false; error: string };

export interface WorkshopPreferenceRequest {
  source: 'vault' | 'pc';
  id: string;
  expectedKey: AccountPinKey;
  expectedLogin: string;
  keep: boolean;
}

export type WorkshopPreferenceResult =
  | { ok: true; key: AccountPinKey; keep: boolean }
  | { ok: false; error: string };

export interface PcSteamAccountView {
  pinKey: AccountPinKey;
  pinnedAt: number | null;
  keepWorkshopSubscriptions?: boolean;
  steamId: string;
  login: string;
  personaName: string;
  mostRecent: boolean;
  rememberPassword: boolean;
  hasSavedSession: boolean;
  lastUsedAt: number | null;
  /** Matching account ID in user's vault if already added (enables full CS2 GC cooldown check). */
  vaultAccountId: string | null;
  lastCheck: AccountCheckResult | null;
}

export type PcRemoveResult =
  | { ok: true }
  | { ok: false; error: string; removed?: boolean; rescan?: boolean };

export type AppMode = 'vault' | 'pc' | 'guard';

export type TokenPlatform = 'client' | 'mobile' | 'web' | 'unknown';

export interface GuardCapabilities {
  hasTotp: boolean;
  hasConfirmations: boolean;
  hasRevocationCode: boolean;
  hasMobileSession: boolean;
  hasCachedMobileSession: boolean;
  hasWebSession: boolean;
  pendingFinalize: boolean;
}

export type GuardEntrySource = 'account' | 'standalone';

/** Safe authenticator view sent to the renderer (raw secrets never leave main). */
export interface GuardEntryView {
  pinKey: AccountPinKey;
  pinnedAt: number | null;
  id: string;
  source: GuardEntrySource;
  accountId: string | null;
  label: string;
  login: string;
  steamId: string | null;
  note: string;
  authKind: SteamAuthKind | null;
  tokenPlatform: TokenPlatform | null;
  onPc: boolean;
  pcLogin: string | null;
  pcSteamId: string | null;
  hasPcSession: boolean;
  deviceId: string | null;
  tokenGid: string | null;
  serialNumber: string | null;
  hasUri: boolean;
  capabilities: GuardCapabilities;
  createdAt: number;
  addedAt: number;
}

export interface GuardCodesSnapshot {
  codes: Record<string, string>;
  remainingSeconds: number;
  epochSlot: number;
  timeOffsetSec: number;
  timeSyncedAt: number | null;
}

export interface SteamTimeSyncInfo {
  offsetSec: number;
  syncedAt: number | null;
  ok: boolean;
  error?: string;
}

export interface GuardPreviewInfo {
  valid: boolean;
  format: 'mafile' | 'shared_secret' | 'otpauth' | null;
  accountName: string | null;
  steamId: string | null;
  hasTotp: boolean;
  hasConfirmations: boolean;
  hasRevocationCode: boolean;
  hasSessionToken: boolean;
  sessionTokenPlatform: TokenPlatform | null;
  sessionTokenMismatch?: boolean;
}

export interface PickedMafileItem {
  name: string;
  stagedId: string;
  preview: GuardPreviewInfo;
}

export type MafileSource = { content: string; stagedId?: never } | { stagedId: string; content?: never };

export type MafileImportRequestItem<Source = MafileSource> = Source & {
  name?: string;
  targetAccountId?: string;
  /** Optional metadata when linking directly to a local PC Steam account (`pc:<steamId>`). */
  targetLogin?: string;
  targetSteamId?: string;
  targetLabel?: string;
  mode?: 'auto' | 'standalone' | 'replace';
};

export type MafileItemResult = { ok: true } | { ok: false; error: string };

export interface MafileImportResult {
  linked: number;
  addedStandalone: number;
  replaced: number;
  skipped: number;
  errors: string[];
  entryIds: string[];
  mafileResults: MafileItemResult[];
}

export type ConfirmationKind =
  | 'trade'
  | 'market'
  | 'api_key'
  | 'phone'
  | 'recovery'
  | 'family'
  | 'account'
  | 'other';

export interface SteamConfirmationView {
  id: string;
  nonce: string;
  creatorId: string;
  type: number;
  kind: ConfirmationKind;
  typeName: string;
  headline: string;
  summary: string[];
  icon: string | null;
  creationTime: number;
  acceptLabel: string;
  cancelLabel: string;
  multi: boolean;
  entryId: string;
  entryLabel: string;
}

export interface ConfirmationItemView {
  name: string;
  icon: string | null;
  rarityColor: string | null;
  amount?: string;
}

export interface ConfirmationDetailsView {
  id: string;
  kind: 'trade' | 'market' | 'generic';
  parseWarning?: string;
  partnerName?: string;
  partnerAvatar?: string | null;
  tradeMessage?: string;
  tradeWarning?: string;
  giveItems: ConfirmationItemView[];
  receiveItems: ConfirmationItemView[];
  itemName?: string;
  itemGame?: string;
  itemIcon?: string | null;
  buyerPays?: string;
  youReceive?: string;
  lines: string[];
}

export interface PendingLoginApprovalView {
  clientId: string;
  version: number;
  ip: string;
  city: string;
  state: string;
  country: string;
  platformType: TokenPlatform;
  deviceFriendlyName: string;
  loginHistory: 'new' | 'seen' | 'unknown';
  locationMismatch: boolean;
  highUsageLogin: boolean;
  requestedPersistence: 'persistent' | 'ephemeral';
  entryId: string;
  entryLabel: string;
}

export type GuardFetchErrorCode =
  | 'NO_GUARD'
  | 'NO_IDENTITY_SECRET'
  | 'NO_SESSION'
  | 'NEEDS_MOBILE_SESSION'
  | 'TOKEN_EXPIRED'
  | 'RATE_LIMITED'
  | 'BAD_CREDENTIALS'
  | 'STEAM_ERROR';

export interface GuardFetchError {
  code: GuardFetchErrorCode;
  message: string;
}

export interface GuardEntryConfirmationsResult {
  entryId: string;
  entryLabel: string;
  confirmations: SteamConfirmationView[];
  confirmationsError: GuardFetchError | null;
  loginApprovals: PendingLoginApprovalView[];
  loginApprovalsError: GuardFetchError | null;
  fetchedAt: number;
}

export interface GuardRefreshProgressEvent {
  entryId: string;
  completed: number;
  total: number;
  result?: GuardEntryConfirmationsResult;
}

export interface DeviceSeenEvent {
  time: number | null;
  ip: string | null;
  country: string | null;
  state: string | null;
  city: string | null;
}

export interface AuthorizedDeviceView {
  tokenId: string;
  description: string;
  platformType: TokenPlatform;
  osType: number;
  osPlatform: number;
  loggedIn: boolean;
  isCurrent: boolean;
  timeUpdated: number | null;
  firstSeen: DeviceSeenEvent | null;
  lastSeen: DeviceSeenEvent | null;
}

export interface TwoFactorStatusView {
  state: number;
  inactivationReason: number;
  authenticatorType: number;
  authenticatorAllowed: boolean;
  steamguardScheme: number;
  tokenGid: string | null;
  emailValidated: boolean;
  deviceIdentifier: string | null;
  timeCreated: number | null;
  revocationAttemptsRemaining: number | null;
  classifiedAgent: string | null;
  timeTransferred: number | null;
  version: number | null;
}

export interface AddAuthenticatorStartResult {
  persistError?: true;
  recoveryAvailable?: true;
  recoveryToken?: string;
  ok: boolean;
  error?: string;
  errorCode?: GuardFetchErrorCode;
  statusCode?: number;
  revocationCode?: string | null;
  phoneNumberHint?: string | null;
  accountName?: string | null;
  steamId?: string | null;
  entryId?: string;
}

export type CancelPendingAuthenticatorResult =
  | { ok: true }
  | { ok: false; reason: 'ACTIVE_ON_STEAM' | 'STATUS_UNKNOWN'; error: string };

export interface GuardMafileExportResult {
  ok: boolean;
  canceled?: boolean;
  path?: string;
  error?: string;
}

export interface RemoveAuthenticatorResult {
  ok: boolean;
  error?: string;
  errorCode?: GuardFetchErrorCode;
  revocationAttemptsRemaining?: number | null;
}

export interface TransferChallengeResult {
  persistError?: true;
  recoveryAvailable?: true;
  recoveryToken?: string;
  ok: boolean;
  error?: string;
  errorCode?: GuardFetchErrorCode;
  revocationCode?: string | null;
  steamId?: string | null;
  entryId?: string;
}

export type BulkImportMafileInput<Source = MafileSource> = Source & {
  name: string;
};

export interface BulkImportOptions<Source = MafileSource> {
  mafiles?: BulkImportMafileInput<Source>[];
  importUnmatchedAsStandalone?: boolean;
}

export interface CheckProgressEvent {
  scope: AppMode;
  bulk: boolean;
  accountId: string;
  state: 'checking' | 'done' | 'error';
  completed: number;
  total: number;
  result?: AccountCheckResult;
  pcResult?: AccountCheckResult;
  vaultAccount?: Pick<SteamAccountView, 'steamId' | 'pinKey' | 'pinnedAt' | 'keepWorkshopSubscriptions'> & { pinKeyChanged: boolean };
}

/** Safe account shape sent to the renderer (secrets stay in main). */
export interface SteamAccountView {
  pinKey: AccountPinKey;
  pinnedAt: number | null;
  keepWorkshopSubscriptions?: boolean;
  id: string;
  label: string;
  login: string;
  steamId: string | null;
  authKind: SteamAuthKind;
  tokenPlatform: TokenPlatform | null;
  hasGuard: boolean;
  guardCapabilities: GuardCapabilities | null;
  note: string;
  createdAt: number;
  lastLoginAt: number | null;
  lastCheck: AccountCheckResult | null;
}

export interface SteamAccountInput {
  id?: string;
  label?: string;
  login: string;
  /** Either a Steam refresh token (JWT) or a plain password. Blank on edit preserves existing secret. */
  secret: string;
  /** Optional maFile JSON, otpauth:// URI, or bare shared_secret. */
  guard?: string;
  stagedId?: string;
  clearGuard?: boolean;
  /** Explicitly link an existing standalone Guard entry (pass null to skip auto-linking). */
  linkStandaloneGuardId?: string | null;
  note?: string;
}

export interface BulkImportResult {
  added: number;
  skipped: number;
  linkedMafiles?: number;
  addedStandalone?: number;
  errors: string[];
  mafileResults: MafileItemResult[];
  importedLineIndices: number[];
}

export interface ClipboardWriteOptions {
  clearAfterMs?: number;
  expiresAt?: number;
}

export interface AppSettings {
  steamPath: string | null;
  steamPaths: string[];
  steamInvisible: boolean;
  unsubscribeWorkshopOnLogin: boolean;
  minimizeToTray: boolean;
  language: AppLanguage;
}

export type LoginStep =
  | 'acquiring-token'
  | 'waiting-guard'
  | 'approving-guard'
  | 'killing-steam'
  | 'writing-vdf'
  | 'encrypting-token'
  | 'launching-steam'
  | 'workshop'
  | 'done';

export interface LoginProgressEvent {
  accountId: string;
  step: LoginStep;
  message?: string;
}

export interface GuardPromptReply {
  requestId?: string;
  code: string | null;
}

export interface GuardPromptRequest {
  requestId: string;
  accountId: string;
  login: string;
  kind: 'totp' | 'email';
}

export interface LoginOptions {
  /** Applies only to this sign-in and can never override a saved exception. */
  skipWorkshop: boolean;
}

export interface WorkshopResult {
  status: 'done' | 'skipped' | 'incomplete' | 'canceled' | 'no-session' | 'rate-limited';
  removed: number;
  remaining?: number;
}

export interface LoginResult {
  ok: boolean;
  error?: string;
  workshop?: WorkshopResult;
}

export interface SteamStatus {
  found: boolean;
  path: string | null;
  autoPath: string | null;
  isCustom: boolean;
  detectedPaths: string[];
  activeUser: string | null;
}

export interface PickSteamDirResult {
  canceled: boolean;
  valid: boolean;
  path: string | null;
}

export interface GuardCodeInfo {
  code: string;
  remainingSeconds: number;
  expiresAt: number;
}
