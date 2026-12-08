import { join } from 'node:path';
import type { AccountCheckResult, LoginProgressEvent, LoginResult } from '@shared/types';
import { m } from '../i18n';
import { computeConnectCacheHdr, encryptConnectCacheToken } from './connect-cache';
import { launchSteam, shutdownSteam } from './control';
import { userConfigDir } from './layout';
import { findSteamInstall } from './paths';
import { setAutoLoginUser } from './registry';
import { acquireRefreshToken } from './session';
import { steam64ToSteam32 } from './steamid';
import { parseSteamTokenInput } from './token';
import { mergeConfigVdf, mergeLocalVdf, mergeLoginUsersVdf, writeLocalConfigVdf } from './vdf';

export interface StoredSteamAccount {
  id: string;
  label: string;
  login: string;
  steamId: string | null;
  authKind: 'token' | 'password';
  secret: string;
  sharedSecret: string | null;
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
  signal: AbortSignal;
}

export const loginSteamAccount = async (opts: LoginSteamOptions): Promise<LoginResult> => {
  const { account, customSteamPath, invisible, onProgress, askGuardCode, signal } = opts;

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
      sharedSecret: account.sharedSecret,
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

  if (signal.aborted) return { ok: false, error: m('Вход отменён', 'Sign-in canceled') };

  const steamId32 = steam64ToSteam32(steamId);

  onProgress({ accountId: account.id, step: 'killing-steam' });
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
  try {
    await writeLocalConfigVdf(join(userConfigDir(layout, steamId32), 'localconfig.vdf'), invisible);
    await mergeConfigVdf(join(layout.configDir, 'config.vdf'), login, steamId);
    await mergeLoginUsersVdf(join(layout.configDir, 'loginusers.vdf'), login, steamId, layout.flavor);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: m(`Ошибка записи VDF: ${detail}`, `Failed to write VDF: ${detail}`),
    };
  }

  onProgress({ accountId: account.id, step: 'encrypting-token' });
  let encryptedHex: string;
  try {
    encryptedHex = await encryptConnectCacheToken(layout, refreshToken, login);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: m(`Ошибка шифрования токена: ${detail}`, `Failed to encrypt token: ${detail}`),
    };
  }

  const hdr = computeConnectCacheHdr(login);
  try {
    await mergeLocalVdf(layout.localVdfPath, hdr, encryptedHex);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: m(`Ошибка записи local.vdf: ${detail}`, `Failed to write local.vdf: ${detail}`),
    };
  }

  try {
    await setAutoLoginUser(layout, login);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: m(`Ошибка записи AutoLoginUser: ${detail}`, `Failed to write AutoLoginUser: ${detail}`),
    };
  }

  onProgress({ accountId: account.id, step: 'launching-steam' });
  launchSteam(install, 'steam://open/games');

  onProgress({ accountId: account.id, step: 'done' });
  return { ok: true };
};
