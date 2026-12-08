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

export interface PcSteamAccountView {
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

export type AppMode = 'vault' | 'pc';

export interface CheckProgressEvent {
  scope: AppMode;
  bulk: boolean;
  accountId: string;
  state: 'checking' | 'done' | 'error';
  phase?: string;
  completed: number;
  total: number;
  result?: AccountCheckResult;
}

/** Safe account shape sent to the renderer (secrets stay in main). */
export interface SteamAccountView {
  id: string;
  label: string;
  login: string;
  steamId: string | null;
  authKind: SteamAuthKind;
  hasGuard: boolean;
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
  /** Optional maFile JSON or bare shared_secret. */
  guard?: string;
  clearGuard?: boolean;
  note?: string;
}

export interface BulkImportResult {
  added: number;
  skipped: number;
  errors: string[];
}

export interface AppSettings {
  steamPath: string | null;
  steamPaths: string[];
  steamInvisible: boolean;
  minimizeToTray: boolean;
  language: AppLanguage;
}

export type LoginStep =
  | 'acquiring-token'
  | 'waiting-guard'
  | 'killing-steam'
  | 'writing-vdf'
  | 'encrypting-token'
  | 'launching-steam'
  | 'done';

export interface LoginProgressEvent {
  accountId: string;
  step: LoginStep;
  message?: string;
}

export interface GuardPromptRequest {
  accountId: string;
  login: string;
  kind: 'totp' | 'email';
}

export interface LoginResult {
  ok: boolean;
  error?: string;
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
}
