import type {
  AppLanguage,
  ConfirmationDetailsView,
  GuardFetchError,
  SteamConfirmationView,
} from '@shared/types';
import { m } from '../i18n';
import type { GuardTarget } from '../store';
import {
  mapConfirmationKind,
  parseConfirmationDetailsHtml,
  sanitizeSteamImageUrl,
} from './guard-html';
import {
  MOBILE_USER_AGENT,
  buildMobileCookieHeader,
  invalidateGuardSession,
  resolveWebSession,
} from './guard-session';
import {
  deriveDeviceId,
  generateConfirmationKey,
  syncSteamTimeOffset,
} from './mafile';

const MOBILECONF_BASE = 'https://steamcommunity.com/mobileconf';
const HTTP_TIMEOUT_MS = 14_000;
const BATCH_CHUNK_SIZE = 25;
const BATCH_CHUNK_DELAY_MS = 350;

interface RawConfItem {
  id?: string | number;
  nonce?: string | number;
  creator_id?: string | number;
  type?: number;
  type_name?: string;
  headline?: string;
  summary?: string[] | string;
  icon?: string;
  creation_time?: number;
  accept?: string;
  cancel?: string;
  multi?: boolean;
}

interface RawGetListResponse {
  success?: boolean;
  needauth?: boolean;
  message?: string;
  detail?: string;
  conf?: RawConfItem[];
}

const buildQueryParams = (params: {
  deviceId: string;
  steamId: string;
  identitySecret: string;
  unixTimeSec: number;
  tag: string;
}): URLSearchParams => {
  const qs = new URLSearchParams();
  qs.set('p', params.deviceId);
  qs.set('a', params.steamId);
  qs.set('k', generateConfirmationKey(params.identitySecret, params.unixTimeSec, params.tag));
  qs.set('t', String(params.unixTimeSec));
  qs.set('m', 'react');
  qs.set('tag', params.tag);
  return qs;
};

const combineSignal = (signal?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

const sleepWithAbort = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

const ensureIdentityContext = (
  target: GuardTarget,
): { ok: true; identitySecret: string } | { ok: false; error: GuardFetchError } => {
  if (!target.guard) {
    return {
      ok: false,
      error: {
        code: 'NO_GUARD',
        message: m('Аутентификатор не привязан', 'Authenticator is not linked'),
      },
    };
  }
  if (!target.guard.identitySecret) {
    return {
      ok: false,
      error: {
        code: 'NO_IDENTITY_SECRET',
        message: m(
          'В записи нет identity_secret — нужен полный .maFile для подтверждений',
          'Missing identity_secret — attach a full .maFile to view confirmations',
        ),
      },
    };
  }
  return { ok: true, identitySecret: target.guard.identitySecret };
};

export const fetchConfirmations = async (
  target: GuardTarget,
  lang: AppLanguage,
  signal?: AbortSignal,
): Promise<{ ok: true; items: SteamConfirmationView[] } | { ok: false; error: GuardFetchError }> => {
  const ctx = ensureIdentityContext(target);
  if (!ctx.ok) return ctx;

  let retriedAuth = false;
  let retriedTime = false;

  while (true) {
    if (signal?.aborted) {
      return {
        ok: false,
        error: { code: 'STEAM_ERROR', message: m('Операция отменена', 'Canceled') },
      };
    }

    const sessionRes = await resolveWebSession(target, {
      forceRefresh: retriedAuth,
      signal,
    });
    if (!sessionRes.ok) return sessionRes;

    const steamId = sessionRes.value.steamId || target.steamId;
    if (!steamId) {
      return {
        ok: false,
        error: {
          code: 'STEAM_ERROR',
          message: m('Не удалось определить SteamID64 аккаунта', 'Could not resolve account SteamID64'),
        },
      };
    }

    const sync = await syncSteamTimeOffset(retriedTime);
    const unixTimeSec = Math.floor(Date.now() / 1000) + sync.offsetSec;
    const deviceId = target.guard!.deviceId || deriveDeviceId(steamId);
    const qs = buildQueryParams({
      deviceId,
      steamId,
      identitySecret: ctx.identitySecret,
      unixTimeSec,
      tag: 'conf',
    });

    let res: Response;
    try {
      res = await fetch(`${MOBILECONF_BASE}/getlist?${qs.toString()}`, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': MOBILE_USER_AGENT,
          Accept: 'application/json, text/plain, */*',
          Cookie: buildMobileCookieHeader(sessionRes.value, lang),
        },
        signal: combineSignal(signal),
      });
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'STEAM_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }

    if (res.status === 429) {
      return {
        ok: false,
        error: {
          code: 'RATE_LIMITED',
          message: m(
            'Steam временно ограничил запросы (HTTP 429) — подождите минуту',
            'Steam rate-limited requests (HTTP 429) — wait a minute',
          ),
        },
      };
    }

    if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
      invalidateGuardSession(target.id);
      if (!retriedAuth) {
        retriedAuth = true;
        continue;
      }
      return {
        ok: false,
        error: {
          code: 'TOKEN_EXPIRED',
          message: m(
            'Веб-сессия отклонена Steam — обновите токен или подключите мобильную сессию',
            'Web session rejected by Steam — refresh token or connect mobile session',
          ),
        },
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        error: {
          code: 'STEAM_ERROR',
          message: `HTTP ${res.status}`,
        },
      };
    }

    let payload: RawGetListResponse;
    try {
      payload = (await res.json()) as RawGetListResponse;
    } catch {
      return {
        ok: false,
        error: {
          code: 'STEAM_ERROR',
          message: m(
            'Steam вернул неожиданный ответ вместо JSON',
            'Steam returned an unexpected non-JSON response',
          ),
        },
      };
    }

    if (payload.needauth) {
      invalidateGuardSession(target.id);
      if (!retriedAuth) {
        retriedAuth = true;
        continue;
      }
      return {
        ok: false,
        error: {
          code: 'TOKEN_EXPIRED',
          message: m(
            'Требуется повторная авторизация Steam (needauth)',
            'Steam requires re-authentication (needauth)',
          ),
        },
      };
    }

    if (!payload.success) {
      const detail = payload.message || payload.detail || '';
      if (!retriedTime && /clock|time|invalid|authenticator/i.test(detail)) {
        retriedTime = true;
        continue;
      }
      return {
        ok: false,
        error: {
          code: 'STEAM_ERROR',
          message:
            detail ||
            m(
              'Не удалось загрузить подтверждения (проверьте identity_secret и время)',
              'Failed to load confirmations (check identity_secret and clock sync)',
            ),
        },
      };
    }

    const rawList = Array.isArray(payload.conf) ? payload.conf : [];
    const items: SteamConfirmationView[] = rawList
      .filter((c) => c && c.id !== undefined && c.nonce !== undefined)
      .map((c) => {
        const type = typeof c.type === 'number' ? c.type : 0;
        const summary = Array.isArray(c.summary)
          ? c.summary.map((s) => String(s).trim()).filter(Boolean)
          : typeof c.summary === 'string' && c.summary.trim()
            ? [c.summary.trim()]
            : [];
        return {
          id: String(c.id),
          nonce: String(c.nonce),
          creatorId: c.creator_id !== undefined ? String(c.creator_id) : '',
          type,
          kind: mapConfirmationKind(type),
          typeName: (c.type_name ?? '').trim() || m('Подтверждение', 'Confirmation'),
          headline: (c.headline ?? '').trim() || (c.type_name ?? '').trim() || `#${c.id}`,
          summary,
          icon: sanitizeSteamImageUrl(c.icon),
          creationTime:
            typeof c.creation_time === 'number' && Number.isFinite(c.creation_time)
              ? c.creation_time * 1000
              : Date.now(),
          acceptLabel: (c.accept ?? '').trim() || m('Принять', 'Accept'),
          cancelLabel: (c.cancel ?? '').trim() || m('Отклонить', 'Cancel'),
          multi: Boolean(c.multi),
          entryId: target.id,
          entryLabel: target.label,
        };
      })
      .sort((a, b) => b.creationTime - a.creationTime);

    return { ok: true, items };
  }
};

export const fetchConfirmationDetails = async (
  target: GuardTarget,
  confirmationId: string,
  lang: AppLanguage,
  signal?: AbortSignal,
): Promise<{ ok: true; details: ConfirmationDetailsView } | { ok: false; error: string }> => {
  const ctx = ensureIdentityContext(target);
  if (!ctx.ok) return { ok: false, error: ctx.error.message };

  const sessionRes = await resolveWebSession(target, { signal });
  if (!sessionRes.ok) return { ok: false, error: sessionRes.error.message };

  const steamId = sessionRes.value.steamId || target.steamId;
  if (!steamId) {
    return {
      ok: false,
      error: m('Не удалось определить SteamID64', 'Could not resolve SteamID64'),
    };
  }

  const sync = await syncSteamTimeOffset(false);
  const unixTimeSec = Math.floor(Date.now() / 1000) + sync.offsetSec;
  const deviceId = target.guard!.deviceId || deriveDeviceId(steamId);
  const tag = `details${confirmationId}`;
  const qs = buildQueryParams({
    deviceId,
    steamId,
    identitySecret: ctx.identitySecret,
    unixTimeSec,
    tag,
  });

  try {
    const res = await fetch(
      `${MOBILECONF_BASE}/details/${encodeURIComponent(confirmationId)}?${qs.toString()}`,
      {
        method: 'GET',
        headers: {
          'User-Agent': MOBILE_USER_AGENT,
          Accept: 'application/json, text/plain, */*',
          Cookie: buildMobileCookieHeader(sessionRes.value, lang),
        },
        signal: combineSignal(signal),
      },
    );
    if (res.status === 429) {
      return {
        ok: false,
        error: m('Лимит запросов Steam (HTTP 429)', 'Steam rate limit (HTTP 429)'),
      };
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = (await res.json()) as { success?: boolean; html?: string; message?: string };
    if (!json.success || typeof json.html !== 'string') {
      return {
        ok: false,
        error:
          json.message ||
          m('Не удалось загрузить детали подтверждения', 'Could not load confirmation details'),
      };
    }
    return { ok: true, details: parseConfirmationDetailsHtml(json.html, confirmationId) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
};

export const respondConfirmation = async (
  target: GuardTarget,
  item: { id: string; nonce: string },
  op: 'allow' | 'cancel',
  lang: AppLanguage,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string }> => {
  const ctx = ensureIdentityContext(target);
  if (!ctx.ok) return { ok: false, error: ctx.error.message };

  const sessionRes = await resolveWebSession(target, { signal });
  if (!sessionRes.ok) return { ok: false, error: sessionRes.error.message };

  const steamId = sessionRes.value.steamId || target.steamId;
  if (!steamId) {
    return {
      ok: false,
      error: m('Не удалось определить SteamID64', 'Could not resolve SteamID64'),
    };
  }

  const sync = await syncSteamTimeOffset(false);
  const unixTimeSec = Math.floor(Date.now() / 1000) + sync.offsetSec;
  const deviceId = target.guard!.deviceId || deriveDeviceId(steamId);
  const qs = buildQueryParams({
    deviceId,
    steamId,
    identitySecret: ctx.identitySecret,
    unixTimeSec,
    tag: op,
  });
  qs.set('op', op);
  qs.set('cid', item.id);
  qs.set('ck', item.nonce);

  try {
    const res = await fetch(`${MOBILECONF_BASE}/ajaxop?${qs.toString()}`, {
      method: 'GET',
      headers: {
        'User-Agent': MOBILE_USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        Cookie: buildMobileCookieHeader(sessionRes.value, lang),
      },
      signal: combineSignal(signal),
    });
    if (res.status === 429) {
      return {
        ok: false,
        error: m('Лимит запросов Steam (HTTP 429)', 'Steam rate limit (HTTP 429)'),
      };
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = (await res.json()) as { success?: boolean; message?: string };
    if (!json.success) {
      return {
        ok: false,
        error:
          json.message ||
          m('Steam отклонил операцию подтверждения', 'Steam rejected the confirmation action'),
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
};

export const respondConfirmationsBatch = async (
  target: GuardTarget,
  items: Array<{ id: string; nonce: string }>,
  op: 'allow' | 'cancel',
  lang: AppLanguage,
  signal?: AbortSignal,
): Promise<{ ok: true; processed: number } | { ok: false; processed: number; error: string }> => {
  if (items.length === 0) return { ok: true, processed: 0 };
  if (items.length === 1) {
    const single = await respondConfirmation(target, items[0]!, op, lang, signal);
    return single.ok ? { ok: true, processed: 1 } : { ok: false, processed: 0, error: single.error };
  }

  const ctx = ensureIdentityContext(target);
  if (!ctx.ok) return { ok: false, processed: 0, error: ctx.error.message };

  const sessionRes = await resolveWebSession(target, { signal });
  if (!sessionRes.ok) return { ok: false, processed: 0, error: sessionRes.error.message };

  const steamId = sessionRes.value.steamId || target.steamId;
  if (!steamId) {
    return {
      ok: false,
      processed: 0,
      error: m('Не удалось определить SteamID64', 'Could not resolve SteamID64'),
    };
  }

  const sync = await syncSteamTimeOffset(false);
  const deviceId = target.guard!.deviceId || deriveDeviceId(steamId);
  let processed = 0;

  for (let start = 0; start < items.length; start += BATCH_CHUNK_SIZE) {
    if (signal?.aborted) {
      return { ok: false, processed, error: m('Операция отменена', 'Canceled') };
    }
    const chunk = items.slice(start, start + BATCH_CHUNK_SIZE);
    const unixTimeSec = Math.floor(Date.now() / 1000) + sync.offsetSec;
    const body = buildQueryParams({
      deviceId,
      steamId,
      identitySecret: ctx.identitySecret,
      unixTimeSec,
      tag: op,
    });
    body.set('op', op);
    for (const item of chunk) {
      body.append('cid[]', item.id);
      body.append('ck[]', item.nonce);
    }

    try {
      const res = await fetch(`${MOBILECONF_BASE}/multiajaxop`, {
        method: 'POST',
        headers: {
          'User-Agent': MOBILE_USER_AGENT,
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
          Accept: 'application/json, text/plain, */*',
          Origin: 'https://steamcommunity.com',
          Referer: `${MOBILECONF_BASE}/getlist`,
          Cookie: buildMobileCookieHeader(sessionRes.value, lang),
        },
        body: body.toString(),
        signal: combineSignal(signal),
      });
      if (res.status === 429) {
        return {
          ok: false,
          processed,
          error: m('Лимит запросов Steam (HTTP 429)', 'Steam rate limit (HTTP 429)'),
        };
      }
      if (!res.ok) return { ok: false, processed, error: `HTTP ${res.status}` };
      const json = (await res.json()) as { success?: boolean; message?: string };
      if (!json.success) {
        return {
          ok: false,
          processed,
          error:
            json.message ||
            m(
              'Steam отклонил массовое подтверждение',
              'Steam rejected the batch confirmation request',
            ),
        };
      }
      processed += chunk.length;
    } catch (err) {
      return {
        ok: false,
        processed,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (start + BATCH_CHUNK_SIZE < items.length) {
      await sleepWithAbort(BATCH_CHUNK_DELAY_MS, signal);
    }
  }

  return { ok: true, processed };
};
