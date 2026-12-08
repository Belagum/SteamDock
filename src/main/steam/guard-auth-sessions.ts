import type {
  AuthorizedDeviceView,
  DeviceSeenEvent,
  GuardFetchError,
  PendingLoginApprovalView,
  TokenPlatform,
} from '@shared/types';
import {
  EAuthSessionSecurityHistory,
  EAuthTokenPlatformType,
  ESessionPersistence,
  LoginApprover,
} from 'steam-session';
import { m } from '../i18n';
import type { GuardTarget } from '../store';
import {
  MOBILE_CLIENT_COOKIES,
  MOBILE_USER_AGENT,
  resolveMobileAccessToken,
  sendUnifiedRpc,
  withCmClient,
} from './guard-session';
import { generateTokenRevokeSignature } from './mafile';

const AUTH_API_BASE = 'https://api.steampowered.com/IAuthenticationService';
const QR_URL_RE = /^https?:\/\/s\.team\/q\/(\d+)\/(\d+)(\?|$)/;
const HTTP_TIMEOUT_MS = 12_000;
const MAX_PENDING_SESSIONS = 10;

const combineSignal = (signal?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

const mapPlatformType = (raw: unknown): TokenPlatform => {
  switch (raw) {
    case EAuthTokenPlatformType.SteamClient:
    case 1:
      return 'client';
    case EAuthTokenPlatformType.WebBrowser:
    case 2:
      return 'web';
    case EAuthTokenPlatformType.MobileApp:
    case 3:
      return 'mobile';
    default:
      return 'unknown';
  }
};

const mapLoginHistory = (raw: unknown): 'new' | 'seen' | 'unknown' => {
  if (raw === EAuthSessionSecurityHistory.NoPriorHistory || raw === 2) return 'new';
  if (raw === EAuthSessionSecurityHistory.UsedPreviously || raw === 1) return 'seen';
  return 'unknown';
};

const formatSteamIp = (raw: unknown): string | null => {
  if (!raw) return null;
  if (typeof raw === 'string') return raw.trim() || null;
  if (typeof raw === 'object') {
    const obj = raw as { v4?: number; v6?: Buffer | Uint8Array | string };
    if (typeof obj.v4 === 'number' && obj.v4 > 0) {
      const n = obj.v4 >>> 0;
      return `${(n >>> 24) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
    }
    if (obj.v6) {
      const buf =
        typeof obj.v6 === 'string' ? Buffer.from(obj.v6, 'base64') : Buffer.from(obj.v6);
      if (buf.length === 16) {
        const parts: string[] = [];
        for (let i = 0; i < 16; i += 2) {
          parts.push(buf.readUInt16BE(i).toString(16));
        }
        return parts.join(':');
      }
    }
  }
  return null;
};

const mapSeenEvent = (raw: unknown): DeviceSeenEvent | null => {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  const time =
    typeof e.time === 'number' && e.time > 0
      ? e.time * 1000
      : typeof e.time === 'string' && /^\d+$/.test(e.time) && Number(e.time) > 0
        ? Number(e.time) * 1000
        : null;
  return {
    time,
    ip: formatSteamIp(e.ip),
    country: typeof e.country === 'string' && e.country.trim() ? e.country.trim() : null,
    state: typeof e.state === 'string' && e.state.trim() ? e.state.trim() : null,
    city: typeof e.city === 'string' && e.city.trim() ? e.city.trim() : null,
  };
};

const mapRawRefreshTokens = (
  body: Record<string, unknown>,
): AuthorizedDeviceView[] => {
  const list = Array.isArray(body.refresh_tokens) ? body.refresh_tokens : [];
  const requesting =
    body.requesting_token !== undefined && body.requesting_token !== null
      ? String(body.requesting_token)
      : null;

  return list
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => {
      const tokenId = String(item.token_id ?? '');
      const timeUpdatedRaw = item.time_updated;
      const timeUpdated =
        typeof timeUpdatedRaw === 'number' && timeUpdatedRaw > 0
          ? timeUpdatedRaw * 1000
          : typeof timeUpdatedRaw === 'string' && /^\d+$/.test(timeUpdatedRaw)
            ? Number(timeUpdatedRaw) * 1000
            : null;
      return {
        tokenId,
        description:
          typeof item.token_description === 'string' && item.token_description.trim()
            ? item.token_description.trim()
            : m('Устройство Steam', 'Steam device'),
        platformType: mapPlatformType(item.platform_type),
        osType: typeof item.os_type === 'number' ? item.os_type : 0,
        osPlatform: typeof item.os_platform === 'number' ? item.os_platform : 0,
        loggedIn: Boolean(item.logged_in),
        isCurrent: requesting !== null && tokenId === requesting,
        timeUpdated,
        firstSeen: mapSeenEvent(item.first_seen),
        lastSeen: mapSeenEvent(item.last_seen),
      };
    })
    .sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      if (a.loggedIn !== b.loggedIn) return a.loggedIn ? -1 : 1;
      return (b.lastSeen?.time ?? b.timeUpdated ?? 0) - (a.lastSeen?.time ?? a.timeUpdated ?? 0);
    });
};

const callAuthWebApi = async (
  method: string,
  accessToken: string,
  inputJson?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ response: Record<string, unknown>; eresult: number; errorMessage?: string }> => {
  const url = `${AUTH_API_BASE}/${method}/v1/?access_token=${encodeURIComponent(accessToken)}`;
  const form = new URLSearchParams();
  if (inputJson && Object.keys(inputJson).length > 0) {
    form.set('input_json', JSON.stringify(inputJson));
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'User-Agent': MOBILE_USER_AGENT,
      Cookie: MOBILE_CLIENT_COOKIES,
      Accept: 'application/json, text/plain, */*',
      ...(form.size > 0
        ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' }
        : { 'Content-Length': '0' }),
    },
    ...(form.size > 0 ? { body: form.toString() } : {}),
    signal: combineSignal(signal),
  });

  if (res.status === 429) {
    throw Object.assign(
      new Error(m('Лимит запросов Steam (HTTP 429)', 'Steam rate limit (HTTP 429)')),
      { eresult: 84 },
    );
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const eresultHeader = res.headers.get('x-eresult');
  const eresult = eresultHeader ? Number.parseInt(eresultHeader, 10) : 1;
  const errorMessage = res.headers.get('x-error_message') ?? undefined;
  const json = (await res.json().catch(() => ({}))) as { response?: Record<string, unknown> };
  return {
    response: json?.response ?? {},
    eresult: Number.isFinite(eresult) ? eresult : 1,
    errorMessage,
  };
};

export const listPendingLoginApprovals = async (
  target: GuardTarget,
  signal?: AbortSignal,
): Promise<
  { ok: true; items: PendingLoginApprovalView[] } | { ok: false; error: GuardFetchError }
> => {
  if (!target.guard?.sharedSecret) {
    return {
      ok: false,
      error: {
        code: 'NO_GUARD',
        message: m('Аутентификатор не привязан', 'Authenticator is not linked'),
      },
    };
  }

  const tokenRes = await resolveMobileAccessToken(target, { signal });
  if (!tokenRes.ok) return tokenRes;

  try {
    const res = await callAuthWebApi(
      'GetAuthSessionsForAccount',
      tokenRes.value.accessToken,
      undefined,
      signal,
    );
    if (res.eresult === 84) {
      return {
        ok: false,
        error: {
          code: 'RATE_LIMITED',
          message: m('Лимит запросов Steam — попробуйте позже', 'Steam rate limit — try again later'),
        },
      };
    }
    if (res.eresult !== 1) {
      return {
        ok: false,
        error: {
          code: res.eresult === 15 ? 'TOKEN_EXPIRED' : 'STEAM_ERROR',
          message: res.errorMessage || `EResult ${res.eresult}`,
        },
      };
    }

    const rawIds = Array.isArray(res.response.client_ids) ? res.response.client_ids : [];
    const clientIds = rawIds.map((id) => String(id)).slice(0, MAX_PENDING_SESSIONS);
    if (clientIds.length === 0) return { ok: true, items: [] };

    const approver = new LoginApprover(tokenRes.value.accessToken, target.guard.sharedSecret);
    const items: PendingLoginApprovalView[] = [];

    for (const clientId of clientIds) {
      if (signal?.aborted) break;
      try {
        const info = await approver.getAuthSessionInfo(`https://s.team/q/1/${clientId}`);
        items.push({
          clientId,
          version: typeof info.version === 'number' && info.version > 0 ? info.version : 1,
          ip: info.ip || '',
          city: info.location?.city || '',
          state: info.location?.state || '',
          country: info.location?.geoloc || '',
          platformType: mapPlatformType(info.platformType),
          deviceFriendlyName:
            info.deviceFriendlyName || m('Неизвестное устройство', 'Unknown device'),
          loginHistory: mapLoginHistory(info.loginHistory),
          locationMismatch: Boolean(info.locationMismatch),
          highUsageLogin: Boolean(info.highUsageLogin),
          requestedPersistence:
            info.requestedPersistence === ESessionPersistence.Ephemeral
              ? 'ephemeral'
              : 'persistent',
          entryId: target.id,
          entryLabel: target.label,
        });
      } catch {
        // Stale or already-consumed auth session — skip quietly.
      }
    }

    return { ok: true, items };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = /429|RateLimit/i.test(msg) ? 'RATE_LIMITED' : 'STEAM_ERROR';
    return { ok: false, error: { code, message: msg } };
  }
};

export const parseSteamQrUrl = (raw: string): { version: number; clientId: string; url: string } | null => {
  const trimmed = raw.trim();
  const match = trimmed.match(QR_URL_RE);
  if (!match) return null;
  return {
    version: Number.parseInt(match[1]!, 10),
    clientId: match[2]!,
    url: `https://s.team/q/${match[1]}/${match[2]}`,
  };
};

export const inspectQrLogin = async (
  target: GuardTarget,
  rawQrUrl: string,
  signal?: AbortSignal,
): Promise<{ ok: true; session: PendingLoginApprovalView } | { ok: false; error: string; errorCode?: GuardFetchError['code'] }> => {
  if (!target.guard?.sharedSecret) {
    return {
      ok: false,
      errorCode: 'NO_GUARD',
      error: m('К аккаунту не привязан Steam Guard', 'Steam Guard is not linked to this account'),
    };
  }
  const parsed = parseSteamQrUrl(rawQrUrl);
  if (!parsed) {
    return {
      ok: false,
      error: m(
        'Некорректная ссылка QR Steam (ожидается https://s.team/q/...)',
        'Invalid Steam QR URL (expected https://s.team/q/...)',
      ),
    };
  }

  const tokenRes = await resolveMobileAccessToken(target, { signal });
  if (!tokenRes.ok) {
    return { ok: false, error: tokenRes.error.message, errorCode: tokenRes.error.code };
  }

  try {
    const approver = new LoginApprover(tokenRes.value.accessToken, target.guard.sharedSecret);
    const info = await approver.getAuthSessionInfo(parsed.url);
    return {
      ok: true,
      session: {
        clientId: parsed.clientId,
        version: typeof info.version === 'number' && info.version > 0 ? info.version : parsed.version,
        ip: info.ip || '',
        city: info.location?.city || '',
        state: info.location?.state || '',
        country: info.location?.geoloc || '',
        platformType: mapPlatformType(info.platformType),
        deviceFriendlyName:
          info.deviceFriendlyName || m('Неизвестное устройство', 'Unknown device'),
        loginHistory: mapLoginHistory(info.loginHistory),
        locationMismatch: Boolean(info.locationMismatch),
        highUsageLogin: Boolean(info.highUsageLogin),
        requestedPersistence:
          info.requestedPersistence === ESessionPersistence.Ephemeral ? 'ephemeral' : 'persistent',
        entryId: target.id,
        entryLabel: target.label,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: /FileNotFound|Expired/i.test(msg)
        ? m('QR-код устарел — обновите его на странице входа', 'QR code expired — refresh it on the sign-in page')
        : msg,
    };
  }
};

export const respondLoginApproval = async (
  target: GuardTarget,
  params: { clientId: string; version: number; approve: boolean; persist?: boolean },
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string }> => {
  if (!target.guard?.sharedSecret) {
    return {
      ok: false,
      error: m('К аккаунту не привязан Steam Guard', 'Steam Guard is not linked to this account'),
    };
  }
  const tokenRes = await resolveMobileAccessToken(target, { signal });
  if (!tokenRes.ok) return { ok: false, error: tokenRes.error.message };

  try {
    const approver = new LoginApprover(tokenRes.value.accessToken, target.guard.sharedSecret);
    await approver.approveAuthSession({
      qrChallengeUrl: `https://s.team/q/${params.version || 1}/${params.clientId}`,
      approve: params.approve,
      persistence:
        params.persist === false
          ? ESessionPersistence.Ephemeral
          : ESessionPersistence.Persistent,
    });
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: /FileNotFound|Expired/i.test(msg)
        ? m('Запрос входа уже истёк или был обработан', 'Login request already expired or was handled')
        : msg,
    };
  }
};

export const listAuthorizedDevices = async (
  target: GuardTarget,
  signal?: AbortSignal,
): Promise<{ ok: true; devices: AuthorizedDeviceView[] } | { ok: false; error: GuardFetchError }> => {
  const mobRes = await resolveMobileAccessToken(target, { signal });
  if (mobRes.ok) {
    try {
      const api = await callAuthWebApi(
        'EnumerateTokens',
        mobRes.value.accessToken,
        undefined,
        signal,
      );
      if (api.eresult === 1) {
        return { ok: true, devices: mapRawRefreshTokens(api.response) };
      }
      if (api.eresult === 84) {
        return {
          ok: false,
          error: {
            code: 'RATE_LIMITED',
            message: m('Лимит запросов Steam — попробуйте позже', 'Steam rate limit — try again later'),
          },
        };
      }
    } catch {
      // Fall through to CM session when possible.
    }
  }

  const cmRes = await withCmClient(
    target,
    async (client) => {
      const rpc = await sendUnifiedRpc(client, 'Authentication.EnumerateTokens#1', {});
      if (rpc.eresult !== 1) {
        throw Object.assign(new Error(rpc.errorMessage || `EResult ${rpc.eresult}`), {
          eresult: rpc.eresult,
        });
      }
      return mapRawRefreshTokens(rpc.body);
    },
    signal,
  );
  if (cmRes.ok) return { ok: true, devices: cmRes.value };
  return { ok: false, error: cmRes.error };
};

export const revokeAuthorizedDevice = async (
  target: GuardTarget,
  tokenId: string,
  action: 'logout' | 'permanent',
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string }> => {
  if (!/^\d+$/.test(tokenId.trim())) {
    return { ok: false, error: m('Некорректный ID токена', 'Invalid token ID') };
  }
  // Valve EAuthTokenRevokeAction: Logout = 0, Permanent = 1
  const revokeAction = action === 'logout' ? 0 : 1;
  const sigBuf = target.guard?.sharedSecret
    ? generateTokenRevokeSignature(target.guard.sharedSecret, tokenId.trim())
    : null;

  const mobRes = await resolveMobileAccessToken(target, { signal });
  if (mobRes.ok) {
    const steamId = mobRes.value.steamId || target.steamId;
    const basePayload: Record<string, unknown> = {
      token_id: tokenId.trim(),
      ...(steamId ? { steamid: steamId } : {}),
      revoke_action: revokeAction,
    };
    try {
      const first = await callAuthWebApi(
        'RevokeRefreshToken',
        mobRes.value.accessToken,
        sigBuf ? { ...basePayload, signature: sigBuf.toString('base64') } : basePayload,
        signal,
      );
      if (first.eresult === 1) return { ok: true };
      // Retry without signature if Steam expects an unsigned own-account call.
      if (sigBuf && (first.eresult === 8 || first.eresult === 15 || first.eresult === 24)) {
        const second = await callAuthWebApi(
          'RevokeRefreshToken',
          mobRes.value.accessToken,
          basePayload,
          signal,
        );
        if (second.eresult === 1) return { ok: true };
        return { ok: false, error: second.errorMessage || `EResult ${second.eresult}` };
      }
      return { ok: false, error: first.errorMessage || `EResult ${first.eresult}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const cmRes = await withCmClient(
    target,
    async (client, steamId) => {
      const basePayload: Record<string, unknown> = {
        token_id: tokenId.trim(),
        steamid: steamId,
        revoke_action: revokeAction,
      };
      const first = await sendUnifiedRpc(
        client,
        'Authentication.RevokeRefreshToken#1',
        sigBuf ? { ...basePayload, signature: sigBuf } : basePayload,
      );
      if (first.eresult === 1) return true;
      if (sigBuf && (first.eresult === 8 || first.eresult === 15 || first.eresult === 24)) {
        const second = await sendUnifiedRpc(
          client,
          'Authentication.RevokeRefreshToken#1',
          basePayload,
        );
        if (second.eresult === 1) return true;
        throw new Error(second.errorMessage || `EResult ${second.eresult}`);
      }
      throw new Error(first.errorMessage || `EResult ${first.eresult}`);
    },
    signal,
  );
  return cmRes.ok ? { ok: true } : { ok: false, error: cmRes.error.message };
};
