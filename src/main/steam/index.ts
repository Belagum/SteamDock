import { join } from 'node:path';
import type { AccountCheckResult, LoginProgressEvent } from '@shared/types';
import { m } from '../i18n';
import { accountSteamIdMismatch, steamIdMismatchMessage } from '../store';
import { computeConnectCacheHdr, encryptConnectCacheToken } from './connect-cache';
import { shutdownSteam } from './control';
import { userConfigDir } from './layout';
import { findSteamInstall } from './paths';
import { canceledLogin, commitSteamLogin } from './login-transaction';
import { acquireRefreshToken } from './session';
import { invalidSteamAccountIdMessage, isDecimalSteamId64, isValidSteamId32, steam64ToSteam32 } from './steamid';
import { parseSteamTokenInput } from './token';
import { mergeConfigVdf, mergeLocalVdf, mergeLoginUsersVdf, writeLocalConfigVdf } from './vdf';

export interface StoredGuardData {
  sharedSecret: string;
  identitySecret: string | null;
  deviceId: string | null;
  revocationCode: string | null;
  serialNumber: string | null;
  tokenGid: string | null;
  secret1: string | null;
  uri: string | null;
  accountName: string | null;
  steamId: string | null;
  serverTime: number | null;
  status: number | null;
  /** True between AddAuthenticator and FinalizeAddAuthenticator so secrets/R-code are never lost. */
  pendingFinalize?: boolean;
  /** Cached refresh token (typically MobileApp) encrypted inside steamdock-vault.dat. */
  mobileRefreshToken: string | null;
  addedAt: number;
}

export interface StoredStandaloneGuard {
  id: string;
  label: string;
  login: string;
  steamId: string | null;
  note: string;
  guard: StoredGuardData;
  createdAt: number;
}

export interface StoredSteamAccount {
  id: string;
  label: string;
  login: string;
  steamId: string | null;
  steamIdFromGuard?: boolean;
  authKind: 'token' | 'password';
  secret: string;
  sharedSecret: string | null;
  guard?: StoredGuardData | null;
  note: string;
  createdAt: number;
  lastLoginAt: number | null;
  lastCheck?: AccountCheckResult | null;
}

export interface LoginSteamOptions {
  account: StoredSteamAccount;
  customSteamPath: string | null;
  invisible: boolean;
  onProgress: (event: LoginProgressEvent) => void;
  askGuardCode: (kind: 'totp' | 'email') => Promise<string | null>;
  verifyAccount?: (resolvedSteamId: string) => Promise<boolean>;
  signal: AbortSignal;
}

type SteamLoginResult = { ok: true; steamId: string } | { ok: false; error: string };

export const loginSteamAccount = async (opts: LoginSteamOptions): Promise<SteamLoginResult> => {
  const { account, customSteamPath, invisible, onProgress, askGuardCode, verifyAccount, signal } = opts;
  if (signal.aborted) return canceledLogin();

  const install = await findSteamInstall(customSteamPath);
  if (!install) {
    return {
      ok: false,
      error: m(
        'Steam не найден. Укажите папку со Steam в настройках.',
        'Steam not found. Select your Steam folder in Settings.',
      ),
    };
  }
  const { layout } = install;

  let refreshToken: string;
  let steamId: string;
  let login = account.login;

  const parsedToken = parseSteamTokenInput(account.secret);

  if (parsedToken && parsedToken.steamId) {
    refreshToken = parsedToken.token;
    steamId = parsedToken.steamId;
    if (!login && parsedToken.login) login = parsedToken.login;
  } else if (account.authKind === 'token') {
    return {
      ok: false,
      error: m(
        'Не удалось прочитать SteamID64 из токена. Проверьте, что вставлен полный Refresh Token (JWT).',
        'Could not read SteamID64 from token. Make sure you pasted the full Refresh Token (JWT).',
      ),
    };
  } else {
    onProgress({ accountId: account.id, step: 'acquiring-token' });
    const res = await acquireRefreshToken({
      login: account.login,
      password: account.secret,
      sharedSecret: account.guard?.sharedSecret ?? account.sharedSecret,
      mobileRefreshToken: account.guard?.mobileRefreshToken ?? null,
      onApprovingGuard: () => onProgress({ accountId: account.id, step: 'approving-guard' }),
      askGuardCode: async (kind) => {
        onProgress({ accountId: account.id, step: 'waiting-guard' });
        return askGuardCode(kind);
      },
      signal,
    });
    if (!res.ok) {
      if (res.error.kind === 'cancelled') {
        return { ok: false, error: m('Вход отменён', 'Sign-in canceled') };
      }
      return { ok: false, error: res.error.message };
    }
    refreshToken = res.data.refreshToken;
    steamId = res.data.steamId;
    login = res.data.accountName || account.login;
  }

  if (signal.aborted) return canceledLogin();
  if (accountSteamIdMismatch(account, steamId)) {
    return { ok: false, error: steamIdMismatchMessage() };
  }
  if (!isDecimalSteamId64(steamId)) return { ok: false, error: invalidSteamAccountIdMessage() };
  const steamId32 = steam64ToSteam32(steamId);
  if (!isValidSteamId32(steamId32)) {
    return { ok: false, error: invalidSteamAccountIdMessage() };
  }

  const accountChanged = () => ({
    ok: false as const,
    error: m('Аккаунт был изменён или удалён во время входа.', 'The account was edited or deleted during sign-in.'),
  });
  if (verifyAccount && !await verifyAccount(steamId)) return accountChanged();
  if (signal.aborted) return canceledLogin();

  onProgress({ accountId: account.id, step: 'encrypting-token' });
  let encryptedHex: string;
  try {
    encryptedHex = await encryptConnectCacheToken(layout, refreshToken, login);
  } catch (err) {
    if (signal.aborted) return canceledLogin();
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: m('Ошибка шифрования токена: ', 'Failed to encrypt token: ') + detail,
    };
  }
  if (signal.aborted) return canceledLogin();

  onProgress({ accountId: account.id, step: 'killing-steam' });
  if (verifyAccount && !await verifyAccount(steamId)) return accountChanged();
  if (signal.aborted) return canceledLogin();
  const closed = await shutdownSteam(install, console, 15_000, signal);
  if (signal.aborted) return { ok: false, error: m('Вход отменён', 'Sign-in canceled') };
  if (!closed) {
    return {
      ok: false,
      error: m(
        'Не удалось закрыть Steam — нажмите Exit Steam вручную и повторите',
        'Failed to close Steam — click Exit Steam manually and try again',
      ),
    };
  }

  onProgress({ accountId: account.id, step: 'writing-vdf' });
  const localConfig = join(userConfigDir(layout, steamId32), 'localconfig.vdf');
  const config = join(layout.configDir, 'config.vdf');
  const loginUsers = join(layout.configDir, 'loginusers.vdf');
  const result = await commitSteamLogin(install, login, [
    { path: localConfig, write: () => writeLocalConfigVdf(localConfig, steamId32, invisible) },
    { path: config, write: () => mergeConfigVdf(config, login, steamId) },
    { path: loginUsers, write: () => mergeLoginUsersVdf(loginUsers, login, steamId, layout.flavor) },
    { path: layout.localVdfPath, write: () => mergeLocalVdf(layout.localVdfPath, computeConnectCacheHdr(login), encryptedHex) },
  ], signal, async () => {
    onProgress({ accountId: account.id, step: 'launching-steam' });
    if (verifyAccount && !await verifyAccount(steamId)) throw new Error(accountChanged().error);
  });
  if (!result.ok) return result;
  onProgress({ accountId: account.id, step: 'done' });
  return { ok: true, steamId };
};
