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
  steamIdMismatch,
  steamIdMismatchMessage,
} from '../store';
import { readLocalRefreshToken } from './connect-cache';
import { type ScannedPcAccount, scanPcSteamAccounts } from './local-scanner';
import { generateSteamGuardCode, getCachedTimeOffsetSec } from './mafile';
import { acquireRefreshToken } from './session';
import { inspectSteamJwt, isCmClientRefreshToken, parseSteamTokenInput } from './token';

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
  refreshToken: string;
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

const sessionGen = new Map<string, number>();
const getSessionGen = (entryId: string): number => sessionGen.get(entryId) ?? 0;

export const invalidateGuardSession = (entryId: string): void => {
  sessionGen.set(entryId, getSessionGen(entryId) + 1);
  inflightWeb.delete(entryId);
  inflightMobile.delete(entryId);
  webCache.delete(entryId);
  mobileAccessCache.delete(entryId);
};

export const clearVolatileMobileToken = (entryId: string): void => {
  volatileMobileRefresh.delete(entryId);
};

export const getVolatileMobileToken = (entryId: string): string | null =>
  volatileMobileRefresh.get(entryId) ?? null;

export const guardSessionIdentityError = (
  target: GuardTarget,
  steamId: string,
): GuardFetchError | null => {
  if (!steamId) {
    return makeErr('STEAM_ERROR', m('Не удалось определить SteamID64 сессии', 'Could not resolve session SteamID64'));
  }
  return steamIdMismatch(target.steamId, steamId) || steamIdMismatch(target.guard?.steamId, steamId)
    ? makeErr('STEAM_ERROR', steamIdMismatchMessage())
    : null;
};

const sessionCanceled = () => makeErr('STEAM_ERROR', m('Операция отменена', 'Canceled'));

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
    if (!info || !isCmClientRefreshToken(parsed.token)) return null;
    if (info.expMs && info.expMs <= Date.now() + 15_000) return null;
    if (expectedSteamId && info.steamId !== expectedSteamId) return null;
    return parsed.token;
  } catch {
    return null;
  }
};

const pickCandidateRefreshTokens = async (target: GuardTarget): Promise<{
  mobile: string | null;
  web: string | null;
  client: string | null;
}> => {
  // A queued operation may still hold the target it received before a session change.
  const current = await getGuardTarget(target.id);
  if (current && (
    steamIdMismatch(target.steamId, current.steamId) ||
    current.login.toLowerCase() !== target.login.toLowerCase() ||
    current.guard?.sharedSecret !== target.guard?.sharedSecret ||
    (current.source === 'account' && target.source === 'account' && current.account.secret !== target.account.secret)
  )) {
    throw new Error(steamIdMismatchMessage());
  }
  const credentials = current ?? target;
  let mobile: string | null = null;
  let web: string | null = null;
  let client: string | null = null;

  const consider = (raw: string | null | undefined) => {
    if (!raw) return;
    const info = inspectSteamJwt(raw);
    if (!info || !info.isRefresh) return;
    if (steamIdMismatch(target.steamId, info.steamId) || steamIdMismatch(target.guard?.steamId, info.steamId)) return;
    if (info.expMs && info.expMs <= Date.now() + 15_000) return;
    if (info.platform === 'mobile' && !mobile) mobile = raw;
    if (info.platform === 'web' && !web) web = raw;
    if (!client && isCmClientRefreshToken(raw)) client = raw;
  };

  consider(volatileMobileRefresh.get(target.id));
  consider(credentials.guard?.mobileRefreshToken);
  if (credentials.source === 'account' && credentials.account.authKind === 'token') {
    consider(credentials.account.secret);
  }

  return { mobile, web, client };
};

const cacheAccessToken = (
  target: GuardTarget, accessToken: string, refreshToken: string, sessionSteamId: string,
  canWrite: () => boolean,
): CachedMobileAccessToken => {
  const inspected = inspectSteamJwt(accessToken);
  const steamId = inspected?.steamId ?? sessionSteamId;
  const identityError = guardSessionIdentityError(target, steamId);
  if (identityError || steamIdMismatch(sessionSteamId, steamId)) {
    throw new Error(identityError?.message ?? steamIdMismatchMessage());
  }
  const entry: CachedMobileAccessToken = {
    accessToken,
    refreshToken,
    steamId,
    expiresAt: inspected?.expMs ?? Date.now() + 60 * 60 * 1000,
  };
  if (canWrite()) mobileAccessCache.set(target.id, entry);
  return entry;
};

const fetchWebCookiesViaMobileToken = async (
  target: GuardTarget,
  refreshToken: string,
  canWrite: () => boolean,
): Promise<CachedWebSession> => {
  const session = new LoginSession(EAuthTokenPlatformType.MobileApp);
  session.refreshToken = refreshToken;
  const rawCookies = await session.getWebCookies();
  const steamId = session.steamID?.toString() ?? '';
  if (session.accessToken) {
    cacheAccessToken(target, session.accessToken, refreshToken, steamId, canWrite);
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
): Promise<CachedWebSession> => {
  const session = new LoginSession(EAuthTokenPlatformType.WebBrowser);
  session.refreshToken = refreshToken;
  const rawCookies = await session.getWebCookies();
  const steamId = session.steamID?.toString() ?? '';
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
  options?: { logonID: number },
): Promise<GuardSessionOutcome<T>> => {
  if (signal?.aborted) {
    return { ok: false, error: makeErr('STEAM_ERROR', m('Операция отменена', 'Canceled')) };
  }

  let tokens: Awaited<ReturnType<typeof pickCandidateRefreshTokens>>;
  try {
    tokens = await pickCandidateRefreshTokens(target);
  } catch (err) {
    return { ok: false, error: classifySessionError(err) };
  }
  const cmToken = tokens.client ?? await readVerifiedLocalPcToken(target);
  if (signal?.aborted) return { ok: false, error: sessionCanceled() };
  const canPassword =
    target.source === 'account' &&
    target.account.authKind === 'password' &&
    Boolean(target.account.secret);

  if (!cmToken && !canPassword) {
    return {
      ok: false,
      error: makeErr(
        tokens.mobile ? 'NEEDS_MOBILE_SESSION' : 'NO_SESSION',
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
        const sid = client.steamID?.getSteamID64() ?? '';
        const identityError = guardSessionIdentityError(target, sid);
        done(identityError ? { ok: false, error: identityError } : { ok: true, value: sid });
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

      if (cmToken && isCmClientRefreshToken(cmToken)) {
        client.logOn({
          ...options,
          refreshToken: cmToken,
          machineName: 'SteamDock',
          autoRelogin: false,
        });
      } else if (canPassword && target.source === 'account') {
        const secret = target.guard?.sharedSecret ?? null;
        const twoFactorCode = secret
          ? generateSteamGuardCode(secret, Date.now(), getCachedTimeOffsetSec())
          : undefined;
        client.logOn({
          ...options,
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
  client: Pick<SteamUser, '_sendUnified'>,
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
        const protoResult = hdr?.proto?.eresult;
        const result = protoResult !== undefined ? protoResult : hdr?.eresult;
        const validResult = typeof result === 'number' && Number.isFinite(result);
        const errorMessage = hdr?.proto?.error_message || hdr?.error_message;
        resolve({
          body: (body ?? {}) as T,
          eresult: validResult ? result : 2,
          errorMessage: errorMessage || (validResult ? undefined :
            m('Ответ Steam не содержит корректный EResult', 'Steam response is missing a valid EResult')),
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
  canWrite: () => boolean,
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

  const identityError = guardSessionIdentityError(target, res.data.steamId);
  if (identityError) return { ok: false, error: identityError };
  await persistMobileSession(target, res.data.refreshToken, canWrite);
  if (!canWrite()) return { ok: false, error: sessionCanceled() };
  if (res.data.accessToken) {
    cacheAccessToken(target, res.data.accessToken, res.data.refreshToken, res.data.steamId, canWrite);
  }
  return { ok: true, value: res.data.refreshToken };
};

const persistMobileSession = async (
  target: GuardTarget,
  token: string,
  canWrite: () => boolean,
): Promise<boolean> => {
  const persisted = await saveMobileRefreshToken(target.id, token, { canWrite, expectedTarget: target });
  if (canWrite()) {
    if (persisted) volatileMobileRefresh.delete(target.id);
    else volatileMobileRefresh.set(target.id, token);
  }
  return persisted;
};

const canAutoAcquireMobile = (target: GuardTarget): boolean =>
  target.source === 'account' && target.account.authKind === 'password' && Boolean(target.guard?.sharedSecret);

/** Try the current MobileApp refresh token, then re-authenticate when the stored credentials allow it. */
const withMobileRefreshToken = async <T>(
  target: GuardTarget,
  token: string | null,
  refresh: (token: string) => Promise<T>,
  canWrite: () => boolean,
  signal?: AbortSignal,
): Promise<GuardSessionOutcome<T>> => {
  try {
    if (token) {
      try {
        return { ok: true, value: await refresh(token) };
      } catch (err) {
        const error = classifySessionError(err);
        if (error.code !== 'TOKEN_EXPIRED' || !canAutoAcquireMobile(target)) return { ok: false, error };
        if (!canWrite()) return { ok: false, error: sessionCanceled() };
        await saveMobileRefreshToken(target.id, null, { canWrite, expectedToken: token }).catch(() => {});
        if (canWrite() && volatileMobileRefresh.get(target.id) === token) volatileMobileRefresh.delete(target.id);
      }
    }
    if (!canWrite()) return { ok: false, error: sessionCanceled() };
    const fresh = await autoAcquireMobileRefreshForPassword(target, canWrite, signal);
    return fresh.ok ? { ok: true, value: await refresh(fresh.value) } : fresh;
  } catch (err) {
    return { ok: false, error: classifySessionError(err) };
  }
};

const resolveCachedSession = <T extends { expiresAt: number; steamId: string }>(
  target: GuardTarget,
  opts: { forceRefresh?: boolean; signal?: AbortSignal } | undefined,
  cache: Map<string, T>,
  inflight: Map<string, Promise<GuardSessionOutcome<T>>>,
  expiryMargin: number,
  refresh: (canWrite: () => boolean) => Promise<GuardSessionOutcome<T>>,
): Promise<GuardSessionOutcome<T>> => {
  const id = target.id;
  if (opts?.signal?.aborted) return Promise.resolve({ ok: false, error: sessionCanceled() });
  if (opts?.forceRefresh) {
    invalidateGuardSession(id);
  } else {
    const cached = cache.get(id);
    if (cached && cached.expiresAt > Date.now() + expiryMargin && !guardSessionIdentityError(target, cached.steamId)) {
      return Promise.resolve({ ok: true, value: cached });
    }
    const existing = inflight.get(id);
    if (existing) {
      return existing.then((result) => {
        if (opts?.signal?.aborted) return { ok: false, error: sessionCanceled() };
        const error = result.ok ? guardSessionIdentityError(target, result.value.steamId) : null;
        return error ? { ok: false, error } : result;
      });
    }
  }

  const gen = getSessionGen(id);
  const canWrite = () => getSessionGen(id) === gen && !opts?.signal?.aborted;
  const task = refresh(canWrite).then((result): GuardSessionOutcome<T> => {
    if (!canWrite()) return { ok: false, error: sessionCanceled() };
    if (result.ok) {
      const error = guardSessionIdentityError(target, result.value.steamId);
      if (error) return { ok: false, error };
      cache.set(id, result.value);
    }
    return result;
  }, (err): GuardSessionOutcome<T> => ({ ok: false, error: classifySessionError(err) })).finally(() => {
    if (inflight.get(id) === task) inflight.delete(id);
  });

  inflight.set(id, task);
  return task;
};

/** Resolves valid Steam Community web cookies. */
export const resolveWebSession = (
  target: GuardTarget,
  opts?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<GuardSessionOutcome<CachedWebSession>> =>
  resolveCachedSession(target, opts, webCache, inflightWeb, 60_000, async (canWrite) => {
    const tokens = await pickCandidateRefreshTokens(target);
    if (!canWrite()) return { ok: false, error: sessionCanceled() };
    if (tokens.mobile) {
      const mobile = await withMobileRefreshToken(
        target, tokens.mobile, (token) => fetchWebCookiesViaMobileToken(target, token, canWrite),
        canWrite, opts?.signal,
      );
      if (mobile.ok || (!tokens.web && !tokens.client)) return mobile;
    }
    if (tokens.web) {
      try {
        return { ok: true, value: await fetchWebCookiesViaWebToken(tokens.web) };
      } catch (err) {
        if (!tokens.client) return { ok: false, error: classifySessionError(err) };
      }
    }
    if (!tokens.client && canAutoAcquireMobile(target)) {
      return withMobileRefreshToken(
        target, null, (token) => fetchWebCookiesViaMobileToken(target, token, canWrite),
        canWrite, opts?.signal,
      );
    }
    return fetchWebCookiesViaCm(target, opts?.signal);
  });

/** Resolves a valid MobileApp access token. */
export const resolveMobileAccessToken = (
  target: GuardTarget,
  opts?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<GuardSessionOutcome<CachedMobileAccessToken>> =>
  resolveCachedSession(target, opts, mobileAccessCache, inflightMobile, ACCESS_TOKEN_MARGIN_MS, async (canWrite) => {
    const { mobile } = await pickCandidateRefreshTokens(target);
    if (!canWrite()) return { ok: false, error: sessionCanceled() };
    return withMobileRefreshToken(target, mobile, async (refreshToken) => {
      const session = new LoginSession(EAuthTokenPlatformType.MobileApp);
      session.refreshToken = refreshToken;
      await session.refreshAccessToken();
      if (!session.accessToken) throw new Error('Steam did not return a MobileApp access token');
      return cacheAccessToken(target, session.accessToken, refreshToken, session.steamID?.toString() ?? '', canWrite);
    }, canWrite, opts?.signal);
  });

const connectCanceled = () => ({ ok: false as const, error: m('Авторизация отменена', 'Sign-in canceled') });

/** One-time password login as MobileApp without overwriting the account's primary login secret. */
export const connectMobileSessionWithPassword = async (params: {
  entryId: string;
  login?: string;
  password: string;
  askGuardCode: (kind: 'totp' | 'email') => Promise<string | null>;
  signal?: AbortSignal;
}): Promise<{ ok: true; steamId: string; persisted: boolean } | { ok: false; error: string }> => {
  const target = await resolveGuardTarget(params.entryId);
  if (params.signal?.aborted) return connectCanceled();
  if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
  const gen = getSessionGen(target.id);
  const login = params.login?.trim() || target.login;
  const password = params.password ||
    (target.source === 'account' && target.account.authKind === 'password' ? target.account.secret : '');
  if (!login) return { ok: false, error: m('Укажите логин Steam', 'Enter a Steam login') };
  if (!password) return { ok: false, error: m('Введите пароль Steam', 'Enter your Steam password') };

  const res = await acquireRefreshToken({
    login,
    password,
    sharedSecret: target.guard?.sharedSecret ?? null,
    platformType: EAuthTokenPlatformType.MobileApp,
    askGuardCode: params.askGuardCode,
    signal: params.signal,
  });
  if (params.signal?.aborted || getSessionGen(target.id) !== gen) return connectCanceled();
  if (!res.ok) {
    return res.error.kind === 'cancelled' ? connectCanceled() : { ok: false, error: res.error.message };
  }
  const identityError = guardSessionIdentityError(target, res.data.steamId);
  if (identityError) return { ok: false, error: identityError.message };

  invalidateGuardSession(target.id);
  const saveGen = getSessionGen(target.id);
  const canWrite = () => !params.signal?.aborted && getSessionGen(target.id) === saveGen;
  try {
    const persisted = await persistMobileSession(target, res.data.refreshToken, canWrite);
    if (!canWrite()) return connectCanceled();
    invalidateGuardSession(target.id);
    if (res.data.accessToken) {
      // The completed save supersedes refreshes started while the old token was still on disk.
      cacheAccessToken(target, res.data.accessToken, res.data.refreshToken, res.data.steamId, () => true);
    }
    return { ok: true, steamId: res.data.steamId, persisted };
  } catch (err) {
    return { ok: false, error: classifySessionError(err).message };
  }
};

export const connectMobileSessionWithToken = async (
  entryId: string,
  rawToken: string,
  isCurrent: () => boolean = () => true,
): Promise<{ ok: true; steamId: string; platform: 'mobile' | 'web' | 'client'; persisted: boolean } | { ok: false; error: string }> => {
  const initialGen = getSessionGen(entryId);
  const target = await resolveGuardTarget(entryId);
  if (!isCurrent() || getSessionGen(entryId) !== initialGen) return connectCanceled();
  if (!target) return { ok: false, error: m('Запись не найдена', 'Entry not found') };
  const parsed = parseSteamTokenInput(rawToken);
  if (!parsed?.token) {
    return { ok: false, error: m('Некорректный JWT-токен Steam', 'Invalid Steam JWT token') };
  }
  const info = inspectSteamJwt(parsed.token);
  if (!info?.isRefresh || !info.steamId) {
    return {
      ok: false,
      error: m('Нужен Refresh Token (JWT с aud: derive)', 'A Refresh Token (JWT with aud: derive) is required'),
    };
  }
  if (info.platform === 'unknown') {
    return { ok: false, error: m('Не удалось определить платформу токена', 'Could not determine token platform') };
  }
  const identityError = guardSessionIdentityError(target, info.steamId);
  if (identityError) return { ok: false, error: identityError.message };

  invalidateGuardSession(target.id);
  const gen = getSessionGen(target.id);
  const canWrite = () => isCurrent() && getSessionGen(target.id) === gen;
  try {
    const persisted = await persistMobileSession(target, parsed.token, canWrite);
    if (!canWrite()) return connectCanceled();
    invalidateGuardSession(target.id);
    return { ok: true, steamId: info.steamId, platform: info.platform, persisted };
  } catch (err) {
    return { ok: false, error: classifySessionError(err).message };
  }
};

export const disconnectMobileSession = async (entryId: string): Promise<void> => {
  invalidateGuardSession(entryId);
  volatileMobileRefresh.delete(entryId);
  await saveMobileRefreshToken(entryId, null);
  // A refresh may have started while the old token was still on disk.
  invalidateGuardSession(entryId);
};

export const clearRevokedMobileSession = async (
  target: GuardTarget,
  tokenId: string,
  currentToken?: string,
): Promise<void> => {
  const stored = (await getGuardTarget(target.id))?.guard?.mobileRefreshToken;
  const volatile = volatileMobileRefresh.get(target.id);
  const revoked = (token: string | null | undefined): token is string =>
    Boolean(token && (token === currentToken || inspectSteamJwt(token)?.jti === tokenId));
  if (currentToken || revoked(stored) || revoked(volatile)) {
    invalidateGuardSession(target.id);
    if (revoked(volatile)) volatileMobileRefresh.delete(target.id);
    if (revoked(stored)) {
      await saveMobileRefreshToken(target.id, null, { expectedToken: stored });
      invalidateGuardSession(target.id);
    }
  }
};
