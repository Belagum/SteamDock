import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { describeCooldownReason } from '@shared/i18n';
import type { AccountCheckResult, CooldownInfo, CooldownSource } from '@shared/types';
import SteamUser from 'steam-user';
import { getMainLanguage, m } from '../i18n';
import { readLocalRefreshToken } from './connect-cache';
import type { StoredSteamAccount } from './index';
import { generateSteamGuardCode, getCachedTimeOffsetSec, normalizeSecretToBase64 } from './mafile';
import { findSteamInstall } from './paths';
import { decodeProtoFields, encodeVarintField, getAllBytes, getUint32 } from './proto-wire';
import { steam64ToSteam32 } from './steamid';
import { inspectSteamJwt, parseSteamTokenInput } from './token';

const CS2_APP_ID = 730;
const DEFAULT_CS2_CLIENT_VERSION = 2000952;
const CS2_VERSION_CACHE_TTL_MS = 60 * 60 * 1000;

// Official CS2 Game Coordinator message IDs (cstrike15_gcmessages.proto / gcsdk_gcmessages.proto)
const MSG_CLIENT_WELCOME = 4004;
const MSG_CLIENT_HELLO = 4006;
const MSG_MM_CLIENT_TO_GC_HELLO = 9109;
const MSG_MM_GC_TO_CLIENT_HELLO = 9110;
const MSG_MM_GC_TO_CLIENT_ABANDON = 9112;
const MSG_SERVER_NOTIFICATION_FOR_USER_PENALTY = 9118;
const MSG_CLIENT_REQUEST_PLAYERS_PROFILE = 9127;
const MSG_PLAYERS_PROFILE = 9128;

const SO_GAME_ACCOUNT_CLIENT_TYPE_ID = 7;

const LOGON_TIMEOUT_MS = 16_000;
const GC_TIMEOUT_MS = 14_000;
const GC_SETTLE_MS = 1_500;
const HTTP_TIMEOUT_MS = 10_000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let cachedCs2Version: { version: number; fetchedAt: number } | null = null;

/** Returns all configured Steam library root folders (always starting with `steamDir`). */
const listSteamLibraries = async (steamDir: string): Promise<string[]> => {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (dir: string) => {
    const clean = dir.trim().replace(/[\\/]+$/, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };

  add(steamDir);
  try {
    const text = await fs.readFile(join(steamDir, 'steamapps', 'libraryfolders.vdf'), 'utf8');
    for (const m of text.matchAll(/"path"\s+"([^"]+)"/gi)) {
      const raw = m[1];
      if (raw) add(raw.replace(/\\\\/g, '\\'));
    }
  } catch {
    // Single default library only
  }
  return out;
};

/** Reads the latest CS2 ClientVersion from local steam.inf, GitHub GameTracking-CS2, or fallback. */
const resolveCs2ClientVersion = async (customSteamPath: string | null, signal: AbortSignal): Promise<number> => {
  if (cachedCs2Version && Date.now() - cachedCs2Version.fetchedAt < CS2_VERSION_CACHE_TTL_MS) {
    return cachedCs2Version.version;
  }

  // 1. Try local CS2 install across all Steam library folders
  try {
    const install = await findSteamInstall(customSteamPath);
    if (install) {
      const libs = await listSteamLibraries(install.layout.steamDir);
      for (const lib of libs) {
        try {
          const localInf = join(
            lib,
            'steamapps',
            'common',
            'Counter-Strike Global Offensive',
            'game',
            'csgo',
            'steam.inf',
          );
          const text = await fs.readFile(localInf, { encoding: 'utf8', signal });
          const m = text.match(/ClientVersion\s*=\s*(\d+)/i);
          if (m?.[1]) {
            const version = Number(m[1]);
            if (version >= 2000000) {
              cachedCs2Version = { version, fetchedAt: Date.now() };
              return version;
            }
          }
        } catch {
          // Try next library
        }
      }
    }
  } catch {
    // CS2 not installed locally — fetch remotely below
  }

  // 2. Try GameTracking-CS2 steam.inf
  try {
    signal.throwIfAborted();
    const res = await fetch(
      'https://raw.githubusercontent.com/SteamDatabase/GameTracking-CS2/master/game/csgo/steam.inf',
      { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), headers: { 'User-Agent': UA } },
    );
    if (res.ok) {
      const text = await res.text();
      const m = text.match(/ClientVersion\s*=\s*(\d+)/i);
      if (m?.[1]) {
        const version = Number(m[1]);
        if (version >= 2000000) {
          cachedCs2Version = { version, fetchedAt: Date.now() };
          return version;
        }
      }
    }
  } catch {
    // Offline or blocked — fall back to last known version
  }

  return cachedCs2Version?.version ?? DEFAULT_CS2_CLIENT_VERSION;
};

/** Maps CS2 `penalty_reason` + `cheating_penalty_level` to a concise localized explanation. */
const describePenaltyReason = (
  reasonCode: number | null,
  cheatingPenaltyLevel: number,
): { label: string; isVacLive: boolean; isCalibration: boolean } =>
  describeCooldownReason(getMainLanguage(), reasonCode, cheatingPenaltyLevel);

/** Normalizes either a duration in seconds or an absolute unix timestamp to remaining seconds. */
const normalizeCooldownSeconds = (raw: number | null, nowMs = Date.now()): number => {
  if (raw === null || !Number.isFinite(raw) || raw <= 0) return 0;
  const nowSec = Math.floor(nowMs / 1000);
  const tenYears = 10 * 365 * 24 * 60 * 60;
  if (raw > nowSec - 86_400 && raw < nowSec + tenYears) {
    return Math.max(0, Math.floor(raw - nowSec));
  }
  return Math.floor(raw);
};

interface GcParsedState {
  ok: boolean;
  penaltySeconds: number;
  penaltyReason: number | null;
  penaltySource: CooldownSource | null;
  communicationCooldown: boolean;
  cheatingPenaltyLevel: number;
  vacBanned: boolean;
  gcVacCode: number;
  playerLevel: number | null;
  prime: boolean | null;
  tradeBanExpiresAt: number | null;
}

const applyMatchmakingHello = (state: GcParsedState, buf: Buffer, nowMs: number) => {
  const fields = decodeProtoFields(buf);
  const rawSeconds = getUint32(fields, 4);
  const rawReason = getUint32(fields, 5);
  const vac = getUint32(fields, 6);
  const level = getUint32(fields, 17);

  const secs = normalizeCooldownSeconds(rawSeconds, nowMs);
  if (secs > state.penaltySeconds) {
    state.penaltySeconds = secs;
    state.penaltySource = state.penaltySource ?? 'gc';
  }
  if (rawReason !== null && (secs > 0 || state.penaltySeconds > 0)) {
    if (state.penaltyReason === null || rawReason > 0) {
      state.penaltyReason = rawReason;
    }
  }
  if (vac !== null && vac > 0) {
    state.vacBanned = true;
    state.gcVacCode = Math.max(state.gcVacCode, vac);
  }
  if (level !== null && level > 0) {
    state.playerLevel = level;
  }
  state.ok = true;
};

const applyClientWelcome = (state: GcParsedState, buf: Buffer, nowMs: number) => {
  const welcomeFields = decodeProtoFields(buf);
  const caches = getAllBytes(welcomeFields, 3); // outofdate_subscribed_caches
  for (const cacheBuf of caches) {
    const cacheFields = decodeProtoFields(cacheBuf);
    const objects = getAllBytes(cacheFields, 2); // objects (SubscribedType)
    for (const objBuf of objects) {
      const objFields = decodeProtoFields(objBuf);
      const typeId = getUint32(objFields, 1);
      if (typeId !== SO_GAME_ACCOUNT_CLIENT_TYPE_ID) continue;
      for (const dataBuf of getAllBytes(objFields, 2)) {
        const meta = decodeProtoFields(dataBuf);
        const elevated = getUint32(meta, 14);
        if (elevated !== null) {
          state.prime = elevated > 0;
        }
        const tradeExpSec = getUint32(meta, 6);
        if (tradeExpSec !== null && tradeExpSec * 1000 > nowMs) {
          state.tradeBanExpiresAt = tradeExpSec * 1000;
        }
      }
    }
  }
};

const applyPenaltyNotification = (state: GcParsedState, buf: Buffer, nowMs: number) => {
  const fields = decodeProtoFields(buf);
  const reason = getUint32(fields, 2);
  const rawSeconds = getUint32(fields, 3);
  const comm = getUint32(fields, 4);
  const cheatLvl = getUint32(fields, 5);

  const secs = normalizeCooldownSeconds(rawSeconds, nowMs);
  if (secs > state.penaltySeconds) {
    state.penaltySeconds = secs;
    state.penaltySource = 'gc-penalty';
  }
  if (reason !== null && (reason > 0 || state.penaltyReason === null)) {
    state.penaltyReason = reason;
  }
  if (comm !== null && comm > 0) {
    state.communicationCooldown = true;
  }
  if (cheatLvl !== null && cheatLvl > state.cheatingPenaltyLevel) {
    state.cheatingPenaltyLevel = cheatLvl;
  }
  state.ok = true;
};

const queryCs2Gc = (
  client: SteamUser,
  accountId32: number,
  clientVersion: number,
  signal: AbortSignal,
): Promise<GcParsedState> =>
  new Promise((resolve) => {
    const state: GcParsedState = {
      ok: false,
      penaltySeconds: 0,
      penaltyReason: null,
      penaltySource: null,
      communicationCooldown: false,
      cheatingPenaltyLevel: 0,
      vacBanned: false,
      gcVacCode: 0,
      playerLevel: null,
      prime: null,
      tradeBanExpiresAt: null,
    };
    if (signal.aborted) return resolve(state);

    let done = false;
    let welcomeReceived = false;
    let gotHello = false;
    let gotProfile = false;
    let helloInterval: ReturnType<typeof setInterval> | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(hardTimer);
      if (helloInterval) clearInterval(helloInterval);
      if (settleTimer) clearTimeout(settleTimer);
      signal.removeEventListener('abort', finish);
      client.removeListener('receivedFromGC', onGc);
      try {
        client.gamesPlayed([]);
      } catch {}
      resolve(state);
    };

    const scheduleSettle = () => {
      if (settleTimer) return;
      settleTimer = setTimeout(finish, GC_SETTLE_MS);
    };

    const sendClientHello = () => {
      if (done || welcomeReceived) return;
      const payload = Buffer.concat([
        encodeVarintField(1, clientVersion),
        encodeVarintField(3, 0),
        encodeVarintField(4, 0),
        encodeVarintField(9, 0),
      ]);
      try {
        client.sendToGC(CS2_APP_ID, MSG_CLIENT_HELLO, {}, payload);
      } catch {}
    };

    const onGc = (appid: number, msgType: number, payload: Buffer) => {
      if (done || appid !== CS2_APP_ID) return;
      const nowMs = Date.now();

      if (msgType === MSG_CLIENT_WELCOME) {
        welcomeReceived = true;
        if (helloInterval) {
          clearInterval(helloInterval);
          helloInterval = null;
        }
        try {
          applyClientWelcome(state, payload, nowMs);
        } catch {}

        // Request both MatchmakingGC2ClientHello and full own PlayersProfile
        try {
          client.sendToGC(CS2_APP_ID, MSG_MM_CLIENT_TO_GC_HELLO, {}, Buffer.alloc(0));
        } catch {}
        try {
          const reqProfile = Buffer.concat([
            encodeVarintField(3, accountId32),
            encodeVarintField(4, 32),
          ]);
          client.sendToGC(CS2_APP_ID, MSG_CLIENT_REQUEST_PLAYERS_PROFILE, {}, reqProfile);
        } catch {}
        return;
      }

      if (msgType === MSG_MM_GC_TO_CLIENT_HELLO) {
        try {
          applyMatchmakingHello(state, payload, nowMs);
          gotHello = true;
        } catch {}
        scheduleSettle();
        return;
      }

      if (msgType === MSG_PLAYERS_PROFILE) {
        try {
          const fields = decodeProtoFields(payload);
          const profiles = getAllBytes(fields, 2);
          if (profiles[0]) applyMatchmakingHello(state, profiles[0], nowMs);
          gotProfile = true;
        } catch {}
        scheduleSettle();
        return;
      }

      if (msgType === MSG_SERVER_NOTIFICATION_FOR_USER_PENALTY) {
        try {
          applyPenaltyNotification(state, payload, nowMs);
        } catch {}
        if (gotHello || gotProfile) scheduleSettle();
        return;
      }

      if (msgType === MSG_MM_GC_TO_CLIENT_ABANDON) {
        try {
          const fields = decodeProtoFields(payload);
          const secs = normalizeCooldownSeconds(getUint32(fields, 3), nowMs);
          const reason = getUint32(fields, 4);
          if (secs > state.penaltySeconds) {
            state.penaltySeconds = secs;
            state.penaltySource = state.penaltySource ?? 'gc';
            if (reason !== null) state.penaltyReason = reason;
          }
          state.ok = true;
        } catch {}
      }
    };

    const hardTimer = setTimeout(finish, GC_TIMEOUT_MS);
    signal.addEventListener('abort', finish, { once: true });
    client.on('receivedFromGC', onGc);

    try {
      client.gamesPlayed([CS2_APP_ID]);
    } catch {
      finish();
      return;
    }

    // Send first hello promptly, then retry every 1.6s until ClientWelcome arrives
    setTimeout(sendClientHello, 300);
    helloInterval = setInterval(sendClientHello, 1600);
  });

interface GcpdParsedState {
  ok: boolean;
  expiresAt: number | null;
  remainingSeconds: number;
  cooldownLevel: number;
  rawLabel: string | null;
}

const decodeHtml = (s: string): string =>
  s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));

const cleanCell = (html: string): string =>
  decodeHtml(html)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const parseGmtTimestamp = (value: string): number | null => {
  const v = value.trim();
  if (!v) return null;
  const iso = v
    .replace(/\s+GMT$/i, 'Z')
    .replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})Z$/i, '$1T$2Z');
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
};

/** Reads CS2 Personal Game Data (GCPD) matchmaking tab for exact cooldown expiration timestamp. */
const fetchGcpdCooldown = async (
  steamId: string,
  cookies: readonly string[],
  signal: AbortSignal,
): Promise<GcpdParsedState> => {
  const out: GcpdParsedState = {
    ok: false,
    expiresAt: null,
    remainingSeconds: 0,
    cooldownLevel: 0,
    rawLabel: null,
  };
  if (cookies.length === 0) return out;

  try {
    const res = await fetch(
      'https://steamcommunity.com/my/gcpd/730/?tab=matchmaking&l=english',
      {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml',
          Cookie: cookies.join('; '),
          Referer: `https://steamcommunity.com/profiles/${steamId}/gcpd/730/`,
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
      },
    );
    if (!res.ok) return out;
    const html = await res.text();
    if (!html.includes('generic_kv_table') && !html.toLowerCase().includes('cooldown')) {
      return out;
    }
    out.ok = true;
    const nowMs = Date.now();

    const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
      .map((rm) =>
        [...rm[1]!.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)]
          .map((cm) => cleanCell(cm[1]!))
          .filter(Boolean),
      )
      .filter((cells) => cells.length > 0);

    const considerExpiry = (labelText: string, valueText: string) => {
      const exp = parseGmtTimestamp(valueText);
      if (!exp || exp <= nowMs) return;
      if (!out.expiresAt || exp > out.expiresAt) {
        out.expiresAt = exp;
        out.remainingSeconds = Math.ceil((exp - nowMs) / 1000);
        out.rawLabel = labelText;
      }
    };

    const considerLevel = (valueText: string) => {
      const m = valueText.match(/\d+/);
      if (m) {
        const lvl = Number(m[0]);
        if (Number.isFinite(lvl) && lvl > out.cooldownLevel) out.cooldownLevel = lvl;
      }
    };

    for (const cells of rows) {
      if (cells.length < 2) continue;
      const label = cells[0]!.toLowerCase();
      const val = cells.slice(1).join(' ');
      if (label.includes('cooldown expiration') || label.includes('penalty expiration')) {
        considerExpiry(cells[0]!, val);
      } else if (label.includes('cooldown level')) {
        considerLevel(val);
      }
    }

    for (let i = 0; i < rows.length - 1; i++) {
      const headers = rows[i]!.map((c) => c.toLowerCase());
      const values = rows[i + 1]!;
      headers.forEach((h, idx) => {
        const val = values[idx];
        if (!val) return;
        if (h.includes('cooldown expiration') || h.includes('penalty expiration')) {
          considerExpiry(rows[i]![idx]!, val);
        } else if (h.includes('cooldown level')) {
          considerLevel(val);
        }
      });
    }
  } catch {
    // Non-fatal — GC still provides cooldown info
  }
  return out;
};

interface PublicProfileState {
  nickname: string | null;
  vacBanned: boolean;
  gameBanned: boolean;
  tradeBanState: string | null;
  limited: boolean | null;
}

const xmlTag = (xml: string, tag: string): string | null => {
  const m = new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))</${tag}>`).exec(
    xml,
  );
  const raw = (m?.[1] ?? m?.[2] ?? '').trim();
  return raw || null;
};

const fetchPublicProfile = async (
  steamId: string,
  signal: AbortSignal,
): Promise<PublicProfileState> => {
  const out: PublicProfileState = {
    nickname: null,
    vacBanned: false,
    gameBanned: false,
    tradeBanState: null,
    limited: null,
  };

  try {
    const [xmlRes, htmlRes] = await Promise.all([
      fetch(`https://steamcommunity.com/profiles/${steamId}/?xml=1`, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.any([signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
      }).catch(() => null),
      fetch(`https://steamcommunity.com/profiles/${steamId}/?l=english`, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.any([signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
      }).catch(() => null),
    ]);

    if (xmlRes?.ok) {
      const xml = await xmlRes.text();
      out.nickname = xmlTag(xml, 'steamID');
      if (xmlTag(xml, 'vacBanned') === '1') out.vacBanned = true;
      const trade = xmlTag(xml, 'tradeBanState');
      if (trade && trade.toLowerCase() !== 'none') out.tradeBanState = trade;
      const lim = xmlTag(xml, 'isLimitedAccount');
      if (lim === '1') out.limited = true;
      else if (lim === '0') out.limited = false;
    }

    if (htmlRes?.ok) {
      const html = await htmlRes.text();
      const banBlock = html.match(/class="profile_ban_status"[\s\S]{0,1200}/i)?.[0] ?? '';
      if (/game ban(?:s)? on record/i.test(banBlock)) {
        out.gameBanned = true;
      }
      if (/VAC ban(?:s)? on record/i.test(banBlock)) {
        out.vacBanned = true;
      }
    }
  } catch {
    // Public profile unreachable
  }
  return out;
};

const mapSteamError = (
  err: Error & { eresult?: number },
  isToken: boolean,
): { status: AccountCheckResult['status']; message: string } => {
  const code = err.eresult;
  const msg = err.message || String(err);

  const result = SteamUser.EResult;
  if (code === result.RateLimitExceeded || code === result.AccountLoginDeniedThrottle || /RateLimit/i.test(msg)) {
    return {
      status: 'rate_limited',
      message: m('Лимит запросов Steam — попробуйте позже', 'Steam rate limit — try again later'),
    };
  }
  if (code === result.AccountLogonDenied || code === result.AccountLoginDeniedNeedTwoFactor || /TwoFactor|Guard|LogonDenied/i.test(msg)) {
    return {
      status: 'needs_guard',
      message: m(
        'Для проверки нужен токен или привязанный maFile',
        'A token or linked maFile is required for checking',
      ),
    };
  }
  if (isToken && (code === result.InvalidSignature || /InvalidSignature/i.test(msg))) {
    return {
      status: 'invalid_session',
      message: m('Сохранённый токен Steam невалиден', 'Saved Steam token is invalid'),
    };
  }
  if (code === result.AccessDenied || /AccessDenied/i.test(msg)) {
    return {
      status: isToken ? 'invalid_session' : 'bad_credentials',
      message: m('Steam отказал во входе', 'Steam denied sign-in'),
    };
  }
  if (code === result.AccountNotFound || /AccountNotFound/i.test(msg)) {
    return {
      status: isToken ? 'invalid_session' : 'bad_credentials',
      message: m('Аккаунт Steam не найден', 'Steam account not found'),
    };
  }
  const invalidPassword = code === result.InvalidPassword || /InvalidPassword/i.test(msg);
  if (isToken && (invalidPassword || code === result.Revoked || code === result.Expired || /Expired|Revoked/i.test(msg))) {
    return {
      status: 'token_expired',
      message: m('Токен истёк или отозван', 'Token expired or revoked'),
    };
  }
  if (invalidPassword) {
    return {
      status: 'bad_credentials',
      message: m('Неверный логин или пароль Steam', 'Invalid Steam login or password'),
    };
  }
  return { status: 'error', message: msg };
};

/**
 * Checks a local PC Steam account by extracting its refresh token from `local.vdf`
 * and running the exact same `checkSteamAccount` flow used for vault token accounts.
 */
export const checkLocalPcSteamAccount = async (opts: {
  steamId: string;
  login: string;
  hasSavedSession: boolean;
  customSteamPath: string | null;
  signal: AbortSignal;
}): Promise<AccountCheckResult> => {
  const { steamId, login, hasSavedSession, customSteamPath, signal } = opts;

  if (signal.aborted) {
    return {
      checkedAt: Date.now(),
      status: 'error',
      error: m('Проверка отменена', 'Check canceled'),
      nickname: null,
      steamId,
      cooldown: null,
      communicationCooldown: false,
      cs2Banned: false,
      gcVacCode: 0,
      vacBanned: false,
      vacBanAppIds: [],
      gameBanned: false,
      communityBanned: false,
      accountLocked: false,
      limited: null,
      tradeBanState: null,
      tradeBanExpiresAt: null,
      prime: null,
      cs2Level: null,
      gcOk: false,
      gcpdOk: false,
    };
  }

  const localToken = await readLocalRefreshToken(customSteamPath, login);
  const mismatched = localToken !== null && parseSteamTokenInput(localToken)?.steamId !== steamId;
  if (!localToken || mismatched) {
    return {
      checkedAt: Date.now(),
      status: 'invalid_session',
      error: mismatched
        ? m('Сохранённая сессия принадлежит другому аккаунту', 'Saved session belongs to another account')
        : hasSavedSession
        ? m(
            'Не удалось извлечь токен из local.vdf — требуется повторный вход',
            'Could not extract token from local.vdf — sign in again',
          )
        : m(
            'Нет сохранённой сессии Steam — требуется вход',
            'No saved Steam session — sign in required',
          ),
      nickname: null,
      steamId,
      cooldown: null,
      communicationCooldown: false,
      cs2Banned: false,
      gcVacCode: 0,
      vacBanned: false,
      vacBanAppIds: [],
      gameBanned: false,
      communityBanned: false,
      accountLocked: false,
      limited: null,
      tradeBanState: null,
      tradeBanExpiresAt: null,
      prime: null,
      cs2Level: null,
      gcOk: false,
      gcpdOk: false,
    };
  }

  return checkSteamAccount(
    {
      id: steamId,
      label: login,
      login,
      steamId,
      authKind: 'token',
      secret: localToken,
      sharedSecret: null,
      note: '',
      createdAt: 0,
      lastLoginAt: null,
    },
    customSteamPath,
    signal,
  );
};

export const checkSteamAccount = async (
  account: StoredSteamAccount,
  customSteamPath: string | null,
  signal: AbortSignal,
): Promise<AccountCheckResult> => {
  const isToken = account.authKind === 'token';
  const parsedToken = isToken ? parseSteamTokenInput(account.secret) : null;
  const knownSteamId = parsedToken?.steamId ?? account.steamId;

  const baseError = (
    status: AccountCheckResult['status'],
    error: string,
  ): AccountCheckResult => ({
    checkedAt: Date.now(),
    status,
    error,
    nickname: null,
    steamId: knownSteamId,
    cooldown: null,
    communicationCooldown: false,
    cs2Banned: false,
    gcVacCode: 0,
    vacBanned: false,
    vacBanAppIds: [],
    gameBanned: false,
    communityBanned: false,
    accountLocked: false,
    limited: null,
    tradeBanState: null,
    tradeBanExpiresAt: null,
    prime: null,
    cs2Level: null,
    gcOk: false,
    gcpdOk: false,
  });

  if (signal.aborted) return baseError('error', m('Проверка отменена', 'Check canceled'));

  if (isToken) {
    const token = parsedToken && inspectSteamJwt(parsedToken.token);
    if (!token?.steamId || token.iss !== 'steam' || !token.isRefresh) {
      return baseError('invalid_session', m('Сохранённый токен Steam невалиден', 'Saved Steam token is invalid'));
    }
    if (token.expMs !== null && token.expMs <= Date.now() + getCachedTimeOffsetSec() * 1000) {
      return baseError('token_expired', m('Токен истёк или отозван', 'Token expired or revoked'));
    }
    if (!token.aud.includes('client')) {
      return baseError('needs_guard', m(
        'Для проверки нужен токен клиента Steam',
        'Checking requires a Steam Client refresh token',
      ));
    }
  }

  // Connect via steam-user without setting Online persona (stays invisible/offline)
  const client = new SteamUser({
    autoRelogin: false,
    enablePicsCache: false,
    dataDirectory: null,
  });

  let vacBannedCm = false;
  let vacBanAppIds: number[] = [];
  let communityBanned = false;
  let accountLocked = false;
  let limitedCm: boolean | null = null;
  let resolvedSteamId: string | null = knownSteamId;
  let accountId32: number | null = knownSteamId ? Number(steam64ToSteam32(knownSteamId)) : null;

  let webCookiesResolve!: (cookies: string[]) => void;
  let webCookiesTimer: ReturnType<typeof setTimeout> | undefined;
  let webCookiesSettled = false;
  const webCookiesPromise = new Promise<string[]>((resolve) => { webCookiesResolve = resolve; });
  const finishWebCookies = (cookies: string[]) => {
    if (webCookiesSettled) return;
    webCookiesSettled = true;
    clearTimeout(webCookiesTimer);
    signal.removeEventListener('abort', onWebAbort);
    webCookiesResolve(cookies);
  };
  const onWebAbort = () => finishWebCookies([]);

  client.on('vacBans', (numBans: number, appids: number[]) => {
    if (numBans > 0) vacBannedCm = true;
    if (Array.isArray(appids)) vacBanAppIds = appids;
  });

  client.on(
    'accountLimitations',
    (limited: boolean, community: boolean, locked: boolean) => {
      limitedCm = limited;
      if (community) communityBanned = true;
      if (locked) accountLocked = true;
    },
  );

  client.on('webSession', (_sessionId: string, cookies: string[]) => {
    if (Array.isArray(cookies) && cookies.length > 0) finishWebCookies(cookies);
  });

  // Never hang on interactive Steam Guard callback during automated check
  let needsGuardTriggered = false;
  client.on('steamGuard', (_domain: string | null, callback: (code: string) => void) => {
    const secret = account.guard?.sharedSecret ?? account.sharedSecret;
    if (secret) {
      try {
        callback(generateSteamGuardCode(secret, Date.now(), getCachedTimeOffsetSec()));
        return;
      } catch {}
    }
    needsGuardTriggered = true;
    try {
      client.logOff();
    } catch {}
  });

  const safeLogOff = () => {
    client.removeAllListeners();
    client.on('error', () => {});
    try {
      client.gamesPlayed([]);
    } catch {}
    try {
      client.logOff();
    } catch {}
  };

  try {
    const logonOutcome = await new Promise<
      { ok: true } | { ok: false; status: AccountCheckResult['status']; message: string }
    >((resolve) => {
      let settled = false;
      const done = (
        res: { ok: true } | { ok: false; status: AccountCheckResult['status']; message: string },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      };

      const onAbort = () =>
        done({ ok: false, status: 'error', message: m('Проверка отменена', 'Check canceled') });
      const timer = setTimeout(
        () =>
          done({
            ok: false,
            status: 'error',
            message: m('Таймаут подключения к Steam', 'Steam connection timed out'),
          }),
        LOGON_TIMEOUT_MS,
      );
      signal.addEventListener('abort', onAbort, { once: true });

      client.once('loggedOn', () => {
        if (client.steamID) {
          resolvedSteamId = client.steamID.getSteamID64();
          accountId32 = client.steamID.accountid;
        }
        done({ ok: true });
      });

      client.once('disconnected', (_eresult: number, msg?: string) => {
        if (needsGuardTriggered) {
          done({
            ok: false,
            status: 'needs_guard',
            message: m(
              'Для проверки нужен токен или привязанный maFile',
              'A token or linked maFile is required for checking',
            ),
          });
        } else {
          done({
            ok: false,
            status: 'error',
            message: msg || m('Соединение со Steam разорвано', 'Disconnected from Steam'),
          });
        }
      });

      client.once('error', (err: Error & { eresult?: number }) => {
        const mapped = mapSteamError(err, isToken);
        done({ ok: false, status: mapped.status, message: mapped.message });
      });

      try {
        if (parsedToken) {
          client.logOn({
            refreshToken: parsedToken.token,
            machineName: 'SteamDock',
            autoRelogin: false,
          });
        } else {
          const guardSecret = account.guard?.sharedSecret ?? account.sharedSecret;
          if (guardSecret && !normalizeSecretToBase64(guardSecret)) {
            done({
              ok: false,
              status: 'needs_guard',
              message: m('Сохранённый секрет Steam Guard невалиден', 'Saved Steam Guard secret is invalid'),
            });
            return;
          }
          const twoFactorCode = guardSecret
            ? generateSteamGuardCode(guardSecret, Date.now(), getCachedTimeOffsetSec())
            : undefined;
          client.logOn({
            accountName: account.login,
            password: account.secret,
            ...(twoFactorCode ? { twoFactorCode } : {}),
            machineName: 'SteamDock',
            autoRelogin: false,
            dontRememberMachine: true,
          });
        }
      } catch (error) {
        const { status, message } = mapSteamError(error instanceof Error ? error : new Error(String(error)), isToken);
        done({ ok: false, status, message });
      }
    });

    if (!logonOutcome.ok) {
      return baseError(logonOutcome.status, logonOutcome.message);
    }

    // Attach silent error handler post-logon so disconnect during GC doesn't crash main
    client.on('error', () => {});

    // Start the web session deadline after CM login. The listener also accepts early cookies.
    if (!webCookiesSettled) {
      webCookiesTimer = setTimeout(onWebAbort, 4500);
      if (signal.aborted) onWebAbort();
      else signal.addEventListener('abort', onWebAbort, { once: true });
    }

    const cs2Version = await resolveCs2ClientVersion(customSteamPath, signal);
    if (signal.aborted) return baseError('error', m('Проверка отменена', 'Check canceled'));
    const sid = resolvedSteamId ?? '';
    const aid32 = accountId32 ?? (sid ? Number(steam64ToSteam32(sid)) : 0);

    const [gc, gcpd, pub] = await Promise.all([
      aid32 > 0
        ? queryCs2Gc(client, aid32, cs2Version, signal)
        : Promise.resolve<GcParsedState>({
            ok: false,
            penaltySeconds: 0,
            penaltyReason: null,
            penaltySource: null,
            communicationCooldown: false,
            cheatingPenaltyLevel: 0,
            vacBanned: false,
            gcVacCode: 0,
            playerLevel: null,
            prime: null,
            tradeBanExpiresAt: null,
          }),
      (async () => {
        if (!sid) return { ok: false, expiresAt: null, remainingSeconds: 0, cooldownLevel: 0, rawLabel: null };
        const cookies = await webCookiesPromise;
        return fetchGcpdCooldown(sid, cookies, signal);
      })(),
      sid
        ? fetchPublicProfile(sid, signal)
        : Promise.resolve<PublicProfileState>({
            nickname: null,
            vacBanned: false,
            gameBanned: false,
            tradeBanState: null,
            limited: null,
          }),
    ]);
    if (signal.aborted) return baseError('error', m('Проверка отменена', 'Check canceled'));

    const nowMs = Date.now();
    const sources: CooldownSource[] = [];
    if (gc.penaltySeconds > 0 && gc.penaltySource) sources.push(gc.penaltySource);
    if (gcpd.remainingSeconds > 0) sources.push('gcpd');

    let cooldown: CooldownInfo | null = null;
    if (gc.penaltySeconds > 0 || gcpd.remainingSeconds > 0) {
      const remainingSeconds = Math.max(gc.penaltySeconds, gcpd.remainingSeconds);
      // Prefer exact GMT timestamp from GCPD when available and matching; otherwise compute from GC seconds.
      const expiresAt =
        gcpd.expiresAt && gcpd.remainingSeconds >= gc.penaltySeconds - 120
          ? gcpd.expiresAt
          : nowMs + remainingSeconds * 1000;
      const desc = describePenaltyReason(gc.penaltyReason, gc.cheatingPenaltyLevel);
      cooldown = {
        expiresAt,
        remainingSeconds,
        reasonCode: gc.penaltyReason,
        reasonLabel: desc.label,
        isVacLive: desc.isVacLive,
        isCalibration: desc.isCalibration,
        cheatingPenaltyLevel: gc.cheatingPenaltyLevel,
        cooldownLevel: gcpd.cooldownLevel,
        sources,
      };
    }

    const cs2Banned = gc.vacBanned || vacBanAppIds.includes(CS2_APP_ID);

    return {
      checkedAt: nowMs,
      status: 'ok',
      nickname: pub.nickname,
      steamId: resolvedSteamId,
      cooldown,
      communicationCooldown: gc.communicationCooldown,
      cs2Banned,
      gcVacCode: gc.gcVacCode,
      vacBanned: vacBannedCm || gc.vacBanned || pub.vacBanned,
      vacBanAppIds,
      gameBanned: pub.gameBanned,
      communityBanned,
      accountLocked,
      limited: limitedCm ?? pub.limited,
      tradeBanState: pub.tradeBanState,
      tradeBanExpiresAt: gc.tradeBanExpiresAt,
      prime: gc.prime,
      cs2Level: gc.playerLevel,
      gcOk: gc.ok,
      gcpdOk: gcpd.ok,
    };
  } finally {
    onWebAbort();
    safeLogOff();
  }
};
