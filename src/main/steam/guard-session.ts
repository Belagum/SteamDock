import { randomBytes } from 'node:crypto';
import type { GuardFetchError, GuardFetchErrorCode } from '@shared/types';
import { EAuthTokenPlatformType, LoginSession } from 'steam-session';
import SteamUser from 'steam-user';
import { m } from '../i18n';
import {
  type GuardTarget,
  getGuardTarget,
  getSettings,
  saveMobileRefreshToken,
} from '../store';
import { readLocalRefreshToken } from './connect-cache';
import { type ScannedPcAccount, scanPcSteamAccounts } from './local-scanner';
import { generateSteamGuardCode, getCachedTimeOffsetSec } from './mafile';
import { acquireRefreshToken } from './session';
import { inspectSteamJwt, parseSteamTokenInput } from './token';

export const MOBILE_USER_AGENT = 'okhttp/4.9.2';
export const MOBILE_CLIENT_COOKIES = 'mobileClient=android; mobileClientVersion=777777 3.10.3';

const WEB_SESSION_TTL_MS = 25 * 60 * 1000;
const ACCESS_TOKEN_MARGIN_MS = 2 * 60 * 1000;
const CM_TIMEOUT_MS = 16_000;

export interface CachedWebSession {
  cookies: string[];
  sessionId: string;
  steamId: string;
  source: 'mobile' | 'web' | 'client';
  expiresAt: number;
}

export interface CachedMobileAccessToken {
  accessToken: string;
  steamId: string;
  expiresAt: number;
}

export type GuardSessionOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: GuardFetchError };

const webCache = new Map<string, CachedWebSession>();
const mobileAccessCache = new Map<string, CachedMobileAccessToken>();
/** In-memory MobileApp refresh token for accounts that don't have a stored `guard` object yet (e.g. during AddAuthenticator wizard). */
const volatileMobileRefresh = new Map<string, string>();

const inflightWeb = new Map<string, Promise<GuardSessionOutcome<CachedWebSession>>>();
const inflightMobile = new Map<string, Promise<GuardSessionOutcome<CachedMobileAccessToken>>>();

const makeErr = (code: GuardFetchErrorCode, message: string): GuardFetchError => ({
  code,
  message,
});

export const invalidateGuardSession = (entryId: string): void => {
  webCache.delete(entryId);
  mobileAccessCache.delete(entryId);
};

export const clearVolatileMobileToken = (entryId: string): void => {
  volatileMobileRefresh.delete(entryId);
};

export const getVolatileMobileToken = (entryId: string): string | null =>
  volatileMobileRefresh.get(entryId) ?? null;

const getEresult = (err: unknown): number | undefined => {
  if (err && typeof err === 'object' && 'eresult' in err) {
    const val = (err as { eresult?: unknown }).eresult;
    return typeof val === 'number' ? val : undefined;
  }
  return undefined;
};

const classifySessionError = (err: unknown): GuardFetchError => {
  const eresult = getEresult(err);
  const msg = err instanceof Error ? err.message : String(err);
  if (eresult === 84 || /RateLimit|429/i.test(msg)) {
    return makeErr(
      'RATE_LIMITED',
      m('Лимит запросов Steam — попробуйте позже', 'Steam rate limit — try again later'),
    );
  }
  if (eresult === 5 || /InvalidPassword/i.test(msg)) {
    return makeErr(
      'BAD_CREDENTIALS',
      m('Неверный логин или пароль Steam', 'Invalid Steam login or password'),
    );
  }
  if (
    eresult === 15 ||
    eresult === 27 ||
    eresult === 63 ||
    /AccessDenied|Expired|Revoked|NotLoggedOn|InvalidLoginAuthCode/i.test(msg)
  ) {
    return makeErr(
      'TOKEN_EXPIRED',
      m(
        'Сессия или токен истекли — переподключите мобильную сессию или обновите токен',
        'Session or token expired — reconnect mobile session or refresh token',
      ),
    );
  }
  return makeErr('STEAM_ERROR', msg || m('Ошибка сессии Steam', 'Steam session error'));
};

const normalizeCookies = (rawCookies: string[]): { cookies: string[]; sessionId: string } => {
  const map = new Map<string, string>();
  for (const item of rawCookies) {
    const clean = item.split(';')[0]?.trim();
    if (!clean) continue;
    const eq = clean.indexOf('=');
    if (eq <= 0) continue;
    map.set(clean.slice(0, eq).trim(), clean.slice(eq + 1).trim());
  }
  let sessionId = map.get('sessionid') ?? '';
  if (!sessionId) {
    sessionId = randomBytes(12).toString('hex');
    map.set('sessionid', sessionId);
  }
  const cookies = [...map.entries()].map(([k, v]) => `${k}=${v}`);
  return { cookies, sessionId };
};

export const buildMobileCookieHeader = (
  session: CachedWebSession,
  lang: 'ru' | 'en',
): string => {
  const base = session.cookies.join('; ');
  const steamLang = lang === 'ru' ? 'russian' : 'english';
  return `${base}; ${MOBILE_CLIENT_COOKIES}; Steam_Language=${steamLang}`;
};

export const matchScannedPcAccount = (
  scanned: ScannedPcAccount[],
  identity: { steamId: string | null; login: string },
): ScannedPcAccount | null => {
  if (identity.steamId) {
    const bySid = scanned.find((p) => p.steamId === identity.steamId);
    if (bySid) return bySid;
  }
  const lower = identity.login.trim().toLowerCase();
  if (!lower) return null;
  const byLogin = scanned.find((p) => p.login.trim().toLowerCase() === lower);
  if (!byLogin) return null;
  if (identity.steamId && byLogin.steamId !== identity.steamId) return null;
  return byLogin;
};

/** Resolves a GuardTarget for Vault accounts, standalone guards, or local PC accounts (`pc:<steamId>`). */
export const resolveGuardTarget = async (id: string): Promise<GuardTarget | null> => {
  const stored = await getGuardTarget(id);
  if (stored) return stored;
  if (!id.startsWith('pc:')) return null;
  const steamId = id.slice(3).trim();
  if (!steamId) return null;
  const settings = await getSettings();
  const scanned = await scanPcSteamAccounts(settings.steamPath).catch(() => []);
  const pc = scanned.find((p) => p.steamId === steamId);
  if (!pc) return null;
  return {
    id,
    source: 'pc',
    account: null,
    guard: null,
    label: pc.personaName || pc.login,
    login: pc.login,
    steamId: pc.steamId,
    hasSavedSession: pc.hasSavedSession,
  };
};

/** Reads and verifies a cached Steam refresh token from local PC `local.vdf` (`ConnectCache`). */
const readVerifiedLocalPcToken = async (target: GuardTarget): Promise<string | null> => {
  try {
    const settings = await getSettings();
    let login = target.login.trim();
    let expectedSteamId = target.steamId;

    if (target.source !== 'pc') {
      const scanned = await scanPcSteamAccounts(settings.steamPath).catch(() => []);
      const matched = matchScannedPcAccount(scanned, { steamId: target.steamId, login });
      if (!matched || !matched.hasSavedSession) return null;
      login = matched.login;
      expectedSteamId = expectedSteamId ?? matched.steamId;
    } else if (!target.hasSavedSession) {
      return null;
    }

    if (!login) return null;
    const raw = await readLocalRefreshToken(settings.steamPath, login);
    if (!raw) return null;
    const parsed = parseSteamTokenInput(raw);
    if (!parsed?.token) return null;
    const info = inspectSteamJwt(parsed.token);
    if (!info || !info.isRefresh) return null;
    if (info.expMs && info.expMs <= Date.now() + 15_000) return null;
    if (expectedSteamId && info.steamId !== expectedSteamId) return null;
    return parsed.token;
  } catch {
    return null;
  }
};

const pickCandidateRefreshTokens = (target: GuardTarget): {
  mobile: string | null;
  web: string | null;
  client: string | null;
} => {
  let mobile: string | null = null;
  let web: string | null = null;
  let client: string | null = null;

  const consider = (raw: string | null | undefined) => {
    if (!raw) return;
    const info = inspectSteamJwt(raw);
    if (!info || !info.isRefresh) return;
    if (info.expMs && info.expMs <= Date.now() + 15_000) return;
    if (info.platform === 'mobile' && !mobile) mobile = raw;
    else if (info.platform === 'web' && !web) web = raw;
    else if (info.platform === 'client' && !client) client = raw;
  };

  consider(volatileMobileRefresh.get(target.id));
  consider(target.guard?.mobileRefreshToken);
  if (target.source === 'account' && target.account.authKind === 'token') {
    consider(target.account.secret);
  }

  return { mobile, web, client };
};

const cacheAccessToken = (entryId: string, accessToken: string, fallbackSteamId: string): CachedMobileAccessToken => {
  const inspected = inspectSteamJwt(accessToken);
  const entry: CachedMobileAccessToken = {
    accessToken,
    steamId: inspected?.steamId ?? fallbackSteamId,
    expiresAt: inspected?.expMs ?? Date.now() + 60 * 60 * 1000,
  };
  mobileAccessCache.set(entryId, entry);
  return entry;
};

const fetchWebCookiesViaMobileToken = async (
  entryId: string,
  refreshToken: string,
  fallbackSteamId: string | null,
): Promise<CachedWebSession> => {
  const session = new LoginSession(EAuthTokenPlatformType.MobileApp);
  session.refreshToken = refreshToken;
  const rawCookies = await session.getWebCookies();
  const steamId = session.steamID?.toString() || fallbackSteamId || inspectSteamJwt(refreshToken)?.steamId || '';
  if (session.accessToken && steamId) {
    cacheAccessToken(entryId, session.accessToken, steamId);
  }
  const { cookies, sessionId } = normalizeCookies(rawCookies);
  if (!cookies.some((c) => c.startsWith('steamLoginSecure='))) {
    throw new Error('Steam did not return steamLoginSecure cookie');
  }
  return {
    cookies,
    sessionId,
    steamId,
    source: 'mobile',
    expiresAt: Date.now() + WEB_SESSION_TTL_MS,
  };
};

const fetchWebCookiesViaWebToken = async (
  refreshToken: string,
  fallbackSteamId: string | null,
): Promise<CachedWebSession> => {
  const session = new LoginSession(EAuthTokenPlatformType.WebBrowser);
  session.refreshToken = refreshToken;
  const rawCookies = await session.getWebCookies();
  const steamId = session.steamID?.toString() || fallbackSteamId || inspectSteamJwt(refreshToken)?.steamId || '';
  const { cookies, sessionId } = normalizeCookies(rawCookies);
  if (!cookies.some((c) => c.startsWith('steamLoginSecure='))) {
    throw new Error('Steam did not return steamLoginSecure cookie');
  }
  return {
    cookies,
    sessionId,
    steamId,
    source: 'web',
    expiresAt: Date.now() + WEB_SESSION_TTL_MS,
  };
};

/** Runs an operation over a short-lived invisible SteamUser CM connection. */
export const withCmClient = async <T>(
  target: GuardTarget,
  run: (client: SteamUser, steamId: string) => Promise<T>,
  signal?: AbortSignal,
): Promise<GuardSessionOutcome<T>> => {
  if (signal?.aborted) {
    return { ok: false, error: makeErr('STEAM_ERROR', m('Операция отменена', 'Canceled')) };
  }

  const tokens = pickCandidateRefreshTokens(target);
  const localPcToken = !tokens.client && !tokens.mobile
    ? await readVerifiedLocalPcToken(target)
    : null;
  const cmToken = tokens.client ?? tokens.mobile ?? localPcToken;
  const canPassword =
    target.source === 'account' &&
    target.account.authKind === 'password' &&
    Boolean(target.account.secret);

  if (!cmToken && !canPassword) {
    return {
      ok: false,
      error: makeErr(
        'NO_SESSION',
        m(
          'Нет токена или пароля для подключения к Steam',
          'No token or password available to connect to Steam',
        ),
      ),
    };
  }

  const client = new SteamUser({
    autoRelogin: false,
    enablePicsCache: false,
    dataDirectory: null,
  });

  const safeLogOff = () => {
    client.removeAllListeners();
    client.on('error', () => {});
    try {
      client.logOff();
    } catch {}
  };

  let needsGuard = false;
  client.on('steamGuard', (_domain: string | null, callback: (code: string) => void) => {
    const secret = target.guard?.sharedSecret ?? null;
    if (secret) {
      try {
        callback(generateSteamGuardCode(secret, Date.now(), getCachedTimeOffsetSec()));
        return;
      } catch {}
    }
    needsGuard = true;
    try {
      client.logOff();
    } catch {}
  });

  try {
    const loggedIn = await new Promise<GuardSessionOutcome<string>>((resolve) => {
      let settled = false;
      const done = (res: GuardSessionOutcome<string>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(res);
      };
      const onAbort = () =>
        done({ ok: false, error: makeErr('STEAM_ERROR', m('Операция отменена', 'Canceled')) });
      const timer = setTimeout(
        () =>
          done({
            ok: false,
            error: makeErr(
              'STEAM_ERROR',
              m('Таймаут подключения к Steam', 'Steam connection timed out'),
            ),
          }),
        CM_TIMEOUT_MS,
      );
      signal?.addEventListener('abort', onAbort, { once: true });

      client.once('loggedOn', () => {
        const sid = client.steamID?.getSteamID64() ?? target.steamId ?? '';
        done({ ok: true, value: sid });
      });
      client.once('error', (err: unknown) => {
        done({ ok: false, error: classifySessionError(err) });
      });
      client.once('disconnected', (_eresult: number, msg?: string) => {
        if (needsGuard) {
          done({
            ok: false,
            error: makeErr(
              'NEEDS_MOBILE_SESSION',
              m(
                'Требуется код Steam Guard — подключите мобильную сессию',
                'Steam Guard code required — connect mobile session',
              ),
            ),
          });
        } else {
          done({
            ok: false,
            error: makeErr(
              'STEAM_ERROR',
              msg || m('Соединение со Steam разорвано', 'Disconnected from Steam'),
            ),
          });
        }
      });

      if (cmToken) {
        client.logOn({
          refreshToken: cmToken,
          machineName: 'SteamDock',
          autoRelogin: false,
        });
      } else if (target.source === 'account') {
        const secret = target.guard?.sharedSecret ?? null;
        const twoFactorCode = secret
          ? generateSteamGuardCode(secret, Date.now(), getCachedTimeOffsetSec())
          : undefined;
        client.logOn({
          accountName: target.account.login,
          password: target.account.secret,
          ...(twoFactorCode ? { twoFactorCode } : {}),
          machineName: 'SteamDock',
          autoRelogin: false,
          dontRememberMachine: true,
        });
      }
    });

    if (!loggedIn.ok) return loggedIn;

    const value = await run(client, loggedIn.value);
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: classifySessionError(err) };
  } finally {
    safeLogOff();
  }
};

/** Helper wrapping `client._sendUnified` into a promise with EResult checking. */
export const sendUnifiedRpc = <T = Record<string, unknown>>(
  client: SteamUser,
  methodName: string,
  payload: Record<string, unknown>,
  timeoutMs = 14_000,
): Promise<{ body: T; eresult: number; errorMessage?: string }> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(m('Таймаут запроса к Steam', 'Steam request timed out')));
    }, timeoutMs);

    try {
      client._sendUnified(methodName, payload, (body, hdr) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const eresult = typeof hdr?.eresult === 'number' ? hdr.eresult : 1;
        resolve({
          body: (body ?? {}) as T,
          eresult,
          ...(hdr?.error_message ? { errorMessage: hdr.error_message } : {}),
        });
      });
    } catch (err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    }
  });

const fetchWebCookiesViaCm = async (
  target: GuardTarget,
  signal?: AbortSignal,
): Promise<GuardSessionOutcome<CachedWebSession>> =>
  withCmClient(
    target,
    (client, steamId) =>
      new Promise<CachedWebSession>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(m('Не удалось получить веб-сессию Steam', 'Timed out fetching Steam web session')));
        }, 12_000);
        const onAbort = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(m('Операция отменена', 'Canceled')));
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        client.once('webSession', (_sid: string, rawCookies: string[]) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          const { cookies, sessionId } = normalizeCookies(rawCookies);
          resolve({
            cookies,
            sessionId,
            steamId,
            source: 'client',
            expiresAt: Date.now() + WEB_SESSION_TTL_MS,
          });
        });

        try {
          client.webLogOn();
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(err);
          }
        }
      }),
    signal,
  );

const autoAcquireMobileRefreshForPassword = async (
  target: GuardTarget,
  signal?: AbortSignal,
): Promise<GuardSessionOutcome<string>> => {
  if (target.source !== 'account' || target.account.authKind !== 'password') {
    return {
      ok: false,
      error: makeErr(
        'NEEDS_MOBILE_SESSION',
        m('Подключите мобильную сессию Steam', 'Connect a Steam mobile session'),
      ),
    };
  }
  const secret = target.guard?.sharedSecret ?? null;
  if (!secret) {
    return {
      ok: false,
      error: makeErr(
        'NEEDS_MOBILE_SESSION',
        m(
          'Для автоматического входа нужен привязанный maFile или одноразовый вход',
          'A linked maFile or one-time mobile sign-in is required',
        ),
      ),
    };
  }
  const res = await acquireRefreshToken({
    login: target.account.login,
    password: target.account.secret,
    sharedSecret: secret,
    platformType: EAuthTokenPlatformType.MobileApp,
    signal,
  });
  if (!res.ok) {
    if (res.error.kind === 'bad-credentials') {
      return { ok: false, error: makeErr('BAD_CREDENTIALS', res.error.message) };
    }
    if (res.error.kind === 'rate-limited') {
      return { ok: false, error: makeErr('RATE_LIMITED', res.error.message) };
    }
    return {
      ok: false,
      error: makeErr(
        'STEAM_ERROR',
        res.error.kind === 'cancelled'
          ? m('Операция отменена', 'Canceled')
          : res.error.message,
      ),
    };
  }

  const persisted = await saveMobileRefreshToken(target.id, res.data.refreshToken);
  if (!persisted) volatileMobileRefresh.set(target.id, res.data.refreshToken);
  if (res.data.accessToken) {
    cacheAccessToken(target.id, res.data.accessToken, res.data.steamId);
  }
  return { ok: true, value: res.data.refreshToken };
};

/** Resolves valid `steamcommunity.com` web cookies (`steamLoginSecure` + `sessionid`). */
export const resolveWebSession = async (
  target: GuardTarget,
  opts?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<GuardSessionOutcome<CachedWebSession>> => {
  if (opts?.forceRefresh) {
    webCache.delete(target.id);
  } else {
    const cached = webCache.get(target.id);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      return { ok: true, value: cached };
    }
  }

  const existing = inflightWeb.get(target.id);
  if (existing && !opts?.forceRefresh) return existing;

  const task = (async (): Promise<GuardSessionOutcome<CachedWebSession>> => {
    const tokens = pickCandidateRefreshTokens(target);

    if (tokens.mobile) {
      try {
        const ws = await fetchWebCookiesViaMobileToken(target.id, tokens.mobile, target.steamId);
        webCache.set(target.id, ws);
        return { ok: true, value: ws };
      } catch (err) {
        const mapped = classifySessionError(err);
        // If cached mobile token died on a password account, re-acquire once automatically.
        if (
          mapped.code === 'TOKEN_EXPIRED' &&
          target.source === 'account' &&
          target.account.authKind === 'password' &&
          target.guard?.sharedSecret
        ) {
          await saveMobileRefreshToken(target.id, null).catch(() => {});
          volatileMobileRefresh.delete(target.id);
          const fresh = await autoAcquireMobileRefreshForPassword(target, opts?.signal);
          if (!fresh.ok) return fresh;
          try {
            const ws = await fetchWebCookiesViaMobileToken(target.id, fresh.value, target.steamId);
            webCache.set(target.id, ws);
            return { ok: true, value: ws };
          } catch (err2) {
            return { ok: false, error: classifySessionError(err2) };
          }
        }
        // Otherwise fall through to web/client token if available.
        if (!tokens.web && !tokens.client) {
          return { ok: false, error: mapped };
        }
      }
    }

    if (tokens.web) {
      try {
        const ws = await fetchWebCookiesViaWebToken(tokens.web, target.steamId);
        webCache.set(target.id, ws);
        return { ok: true, value: ws };
      } catch (err) {
        if (!tokens.client) return { ok: false, error: classifySessionError(err) };
      }
    }

    if (tokens.client) {
      const viaCm = await fetchWebCookiesViaCm(target, opts?.signal);
      if (viaCm.ok) {
        webCache.set(target.id, viaCm.value);
      }
      return viaCm;
    }

    if (target.source === 'account' && target.account.authKind === 'password') {
      const acquired = await autoAcquireMobileRefreshForPassword(target, opts?.signal);
      if (!acquired.ok) return acquired;
      try {
        const ws = await fetchWebCookiesViaMobileToken(target.id, acquired.value, target.steamId);
        webCache.set(target.id, ws);
        return { ok: true, value: ws };
      } catch (err) {
        return { ok: false, error: classifySessionError(err) };
      }
    }

    // Fallback: use cached local Steam PC session from `local.vdf` (matching login & SteamID64).
    const localToken = await readVerifiedLocalPcToken(target);
    if (localToken) {
      const viaCm = await fetchWebCookiesViaCm(target, opts?.signal);
      if (viaCm.ok) {
        webCache.set(target.id, viaCm.value);
      }
      return viaCm;
    }

    return {
      ok: false,
      error: makeErr(
        'NO_SESSION',
        m(
          'Нет активной сессии — привяжите токен/пароль или подключите мобильную сессию',
          'No active session — link a token/password or connect a mobile session',
        ),
      ),
    };
  })().finally(() => {
    inflightWeb.delete(target.id);
  });

  inflightWeb.set(target.id, task);
  return task;
};

/** Resolves a valid `MobileApp` access token (`aud` includes `'mobile'`, not `'derive'`). */
export const resolveMobileAccessToken = async (
  target: GuardTarget,
  opts?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<GuardSessionOutcome<CachedMobileAccessToken>> => {
  if (opts?.forceRefresh) {
    mobileAccessCache.delete(target.id);
  } else {
    const cached = mobileAccessCache.get(target.id);
    if (cached && cached.expiresAt > Date.now() + ACCESS_TOKEN_MARGIN_MS) {
      return { ok: true, value: cached };
    }
  }

  const existing = inflightMobile.get(target.id);
  if (existing && !opts?.forceRefresh) return existing;

  const task = (async (): Promise<GuardSessionOutcome<CachedMobileAccessToken>> => {
    const tokens = pickCandidateRefreshTokens(target);

    const refreshFrom = async (refreshToken: string): Promise<CachedMobileAccessToken> => {
      const session = new LoginSession(EAuthTokenPlatformType.MobileApp);
      session.refreshToken = refreshToken;
      await session.refreshAccessToken();
      if (!session.accessToken) {
        throw new Error('Steam did not return a MobileApp access token');
      }
      const sid = session.steamID?.toString() || target.steamId || '';
      return cacheAccessToken(target.id, session.accessToken, sid);
    };

    if (tokens.mobile) {
      try {
        const at = await refreshFrom(tokens.mobile);
        return { ok: true, value: at };
      } catch (err) {
        const mapped = classifySessionError(err);
        if (
          mapped.code === 'TOKEN_EXPIRED' &&
          target.source === 'account' &&
          target.account.authKind === 'password' &&
          target.guard?.sharedSecret
        ) {
          await saveMobileRefreshToken(target.id, null).catch(() => {});
          volatileMobileRefresh.delete(target.id);
          const fresh = await autoAcquireMobileRefreshForPassword(target, opts?.signal);
          if (!fresh.ok) return fresh;
          try {
            return { ok: true, value: await refreshFrom(fresh.value) };
          } catch (err2) {
            return { ok: false, error: classifySessionError(err2) };
          }
        }
        return { ok: false, error: mapped };
      }
    }

    if (target.source === 'account' && target.account.authKind === 'password') {
      const acquired = await autoAcquireMobileRefreshForPassword(target, opts?.signal);
      if (!acquired.ok) return acquired;
      try {
        return { ok: true, value: await refreshFrom(acquired.value) };
      } catch (err) {
        return { ok: false, error: classifySessionError(err) };
      }
    }

    return {
      ok: false,
      error: makeErr(
        'NEEDS_MOBILE_SESSION',
        m(
          'Для push-входов, QR и мобильных операций нужна MobileApp-сессия (войдите один раз паролем или вставьте MobileApp JWT)',
          'Push approvals, QR login, and mobile operations require a MobileApp session (sign in once with password or paste a MobileApp JWT)',
        ),
      ),
    };
  })().finally(() => {
    inflightMobile.delete(target.id);
  });

  inflightMobile.set(target.id, task);
  return task;
};

/** One-time password login as `MobileApp` without overwriting the account's primary login secret. */
export const connectMobileSessionWithPassword = async (params: {
  entryId: string;
  login?: string;
  password: string;
  askGuardCode: (kind: 'totp' | 'email') => Promise<string | null>;
  signal?: AbortSignal;
}): Promise<{ ok: true; steamId: string } | { ok: false; error: string }> => {
  const target = await resolveGuardTarget(params.entryId);
  if (!target) {
    return { ok: false, error: m('Запись не найдена', 'Entry not found') };
  }
  const login = (params.login ?? '').trim() || target.login;
  const password =
    params.password ||
    (target.source === 'account' && target.account.authKind === 'password'
      ? target.account.secret
      : '');
  if (!login) {
    return { ok: false, error: m('Укажите логин Steam', 'Enter a Steam login') };
  }
  if (!password) {
    return { ok: false, error: m('Введите пароль Steam', 'Enter your Steam password') };
  }

  const res = await acquireRefreshToken({
    login,
    password,
    sharedSecret: target.guard?.sharedSecret ?? null,
    platformType: EAuthTokenPlatformType.MobileApp,
    askGuardCode: params.askGuardCode,
    signal: params.signal,
  });
  if (!res.ok) {
    if (res.error.kind === 'cancelled') {
      return { ok: false, error: m('Авторизация отменена', 'Sign-in canceled') };
    }
    return { ok: false, error: res.error.message };
  }

  if (target.steamId && res.data.steamId !== target.steamId) {
    return {
      ok: false,
      error: m(
        `Вошли в другой аккаунт (${res.data.steamId} вместо ${target.steamId})`,
        `Signed into a different account (${res.data.steamId} instead of ${target.steamId})`,
      ),
    };
  }

  invalidateGuardSession(target.id);
  const persisted = await saveMobileRefreshToken(target.id, res.data.refreshToken);
  if (!persisted) volatileMobileRefresh.set(target.id, res.data.refreshToken);
  if (res.data.accessToken) {
    cacheAccessToken(target.id, res.data.accessToken, res.data.steamId);
  }
  return { ok: true, steamId: res.data.steamId };
};

export const connectMobileSessionWithToken = async (
  entryId: string,
  rawToken: string,
): Promise<{ ok: true; steamId: string; platform: 'mobile' | 'web' | 'client' } | { ok: false; error: string }> => {
  const target = await resolveGuardTarget(entryId);
  if (!target) {
    return { ok: false, error: m('Запись не найдена', 'Entry not found') };
  }
  const parsed = parseSteamTokenInput(rawToken);
  if (!parsed?.token) {
    return { ok: false, error: m('Некорректный JWT-токен Steam', 'Invalid Steam JWT token') };
  }
  const info = inspectSteamJwt(parsed.token);
  if (!info || !info.isRefresh || !info.steamId) {
    return {
      ok: false,
      error: m(
        'Нужен Refresh Token (JWT с aud: derive), а не access token',
        'A Refresh Token (JWT with aud: derive) is required, not an access token',
      ),
    };
  }
  if (info.platform === 'unknown') {
    return {
      ok: false,
      error: m('Не удалось определить платформу токена', 'Could not determine token platform'),
    };
  }
  if (target.steamId && info.steamId !== target.steamId) {
    return {
      ok: false,
      error: m(
        `Токен принадлежит другому аккаунту (${info.steamId})`,
        `Token belongs to a different account (${info.steamId})`,
      ),
    };
  }

  invalidateGuardSession(target.id);
  const persisted = await saveMobileRefreshToken(target.id, parsed.token);
  if (!persisted) volatileMobileRefresh.set(target.id, parsed.token);
  return { ok: true, steamId: info.steamId, platform: info.platform };
};

export const disconnectMobileSession = async (entryId: string): Promise<void> => {
  invalidateGuardSession(entryId);
  volatileMobileRefresh.delete(entryId);
  await saveMobileRefreshToken(entryId, null);
};
