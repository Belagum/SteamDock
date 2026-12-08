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
  guardSessionIdentityError,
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
const mutationQueue = new Map<string, Promise<void>>();
const lastMutationTimestamp = new Map<string, number>();

const queueMutation = <T>(entryId: string, run: () => Promise<T>): Promise<T> => {
  const operation = (mutationQueue.get(entryId) ?? Promise.resolve()).then(run);
  const tail = operation.then(() => {}, () => {});
  mutationQueue.set(entryId, tail);
  void tail.then(() => {
    if (mutationQueue.get(entryId) === tail) mutationQueue.delete(entryId);
  });
  return operation;
};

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

interface MobileConfResponse {
  success?: boolean;
  needauth?: boolean;
  message?: string;
  detail?: string;
  conf?: RawConfItem[];
  html?: string;
}

type MobileConfOutcome =
  | { ok: true; value: MobileConfResponse }
  | { ok: false; error: GuardFetchError };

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

const requestError = (code: GuardFetchError['code'], message: string): MobileConfOutcome =>
  ({ ok: false, error: { code, message } });

const nextMutationTimestamp = async (
  entryId: string, tag: string, offsetSec: number, signal?: AbortSignal,
): Promise<number> => {
  const key = entryId + ':' + tag;
  const last = lastMutationTimestamp.get(key) ?? 0;
  while (!signal?.aborted) {
    const nowMs = Date.now();
    const unixTimeSec = Math.floor(nowMs / 1000) + offsetSec;
    if (unixTimeSec > last) {
      lastMutationTimestamp.set(key, unixTimeSec);
      return unixTimeSec;
    }
    await sleepWithAbort(1000 - nowMs % 1000, signal);
  }
  throw new Error(m('Операция отменена', 'Canceled'));
};

const requestMobileConf = async (
  target: GuardTarget,
  lang: AppLanguage,
  req: {
    path: string;
    tag: string;
    identitySecret: string;
    method?: 'GET' | 'POST';
    mutate?: boolean;
    addParams?: (qs: URLSearchParams) => void;
    retryClock?: boolean;
  },
  signal?: AbortSignal,
): Promise<MobileConfOutcome> => {
  let retriedAuth = false;
  let retriedTime = false;
  let forceRefresh = false;
  let forceTimeSync = false;
  while (true) {
    if (signal?.aborted) return requestError('STEAM_ERROR', m('Операция отменена', 'Canceled'));
    const session = await resolveWebSession(target, { forceRefresh, signal });
    forceRefresh = false;
    if (!session.ok) return session;
    const { steamId } = session.value;
    const identityError = guardSessionIdentityError(target, steamId);
    if (identityError) return { ok: false, error: identityError };

    try {
      const sync = await syncSteamTimeOffset(forceTimeSync);
      forceTimeSync = false;
      const unixTimeSec = req.mutate
        ? await nextMutationTimestamp(target.id, req.tag, sync.offsetSec, signal)
        : Math.floor(Date.now() / 1000) + sync.offsetSec;
      const qs = buildQueryParams({
        deviceId: target.guard?.deviceId || deriveDeviceId(steamId),
        steamId,
        identitySecret: req.identitySecret,
        unixTimeSec,
        tag: req.tag,
      });
      req.addParams?.(qs);
      const post = req.method === 'POST';
      const url = MOBILECONF_BASE + '/' + req.path + (post ? '' : '?' + qs.toString());
      const response = await fetch(url, {
        method: post ? 'POST' : 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': MOBILE_USER_AGENT,
          Accept: 'application/json, text/plain, */*',
          Cookie: buildMobileCookieHeader(session.value, lang),
          ...(post ? {
            'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
            Origin: 'https://steamcommunity.com',
            Referer: MOBILECONF_BASE + '/getlist',
          } : {}),
        },
        ...(post ? { body: qs.toString() } : {}),
        signal: combineSignal(signal),
      });
      if (response.status === 429) {
        return requestError('RATE_LIMITED', m('Лимит запросов Steam (HTTP 429)', 'Steam rate limit (HTTP 429)'));
      }
      const unauthorized = [401, 403].includes(response.status) ||
        (response.status >= 300 && response.status < 400);
      let value: MobileConfResponse | undefined;
      if (unauthorized) {
        await response.body?.cancel().catch(() => {});
      } else {
        if (!response.ok) return requestError('STEAM_ERROR', 'HTTP ' + response.status);
        const payload: unknown = await response.json().catch(() => null);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return requestError('STEAM_ERROR', m('Steam вернул неожиданный ответ вместо JSON',
            'Steam returned an unexpected non-JSON response'));
        }
        value = payload as MobileConfResponse;
      }

      if (!value || value.needauth === true) {
        invalidateGuardSession(target.id);
        if (retriedAuth) break;
        retriedAuth = true;
        forceRefresh = true;
        continue;
      }
      if (req.retryClock && !retriedTime && !value.success &&
          /clock|time|invalid|authenticator/i.test(value.message || value.detail || '')) {
        retriedTime = true;
        forceTimeSync = true;
        continue;
      }
      return { ok: true, value };
    } catch (err) {
      return requestError('STEAM_ERROR', err instanceof Error ? err.message : String(err));
    }
  }

  return requestError('TOKEN_EXPIRED', m(
    'Веб-сессия отклонена Steam — обновите токен или подключите мобильную сессию',
    'Web session rejected by Steam — refresh token or connect mobile session',
  ));
};

export const fetchConfirmations = async (
  target: GuardTarget,
  lang: AppLanguage,
  signal?: AbortSignal,
): Promise<{ ok: true; items: SteamConfirmationView[] } | { ok: false; error: GuardFetchError }> => {
  const ctx = ensureIdentityContext(target);
  if (!ctx.ok) return ctx;

  const result = await requestMobileConf(target, lang, {
    path: 'getlist', tag: 'conf', identitySecret: ctx.identitySecret, retryClock: true,
  }, signal);
  if (!result.ok) return result;
  if (!result.value.success) {
    return {
      ok: false,
      error: {
        code: 'STEAM_ERROR',
        message: result.value.message || result.value.detail || m(
          'Не удалось загрузить подтверждения (проверьте identity_secret и время)',
          'Failed to load confirmations (check identity_secret and clock sync)',
        ),
      },
    };
  }

  const rawList = Array.isArray(result.value.conf) ? result.value.conf : [];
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
};

export const fetchConfirmationDetails = async (
  target: GuardTarget,
  confirmationId: string,
  lang: AppLanguage,
  signal?: AbortSignal,
): Promise<{ ok: true; details: ConfirmationDetailsView } | { ok: false; error: string }> => {
  const ctx = ensureIdentityContext(target);
  if (!ctx.ok) return { ok: false, error: ctx.error.message };
  const res = await requestMobileConf(target, lang, {
    path: 'details/' + encodeURIComponent(confirmationId),
    tag: 'details' + confirmationId,
    identitySecret: ctx.identitySecret,
  }, signal);
  if (!res.ok) return { ok: false, error: res.error.message };
  if (!res.value.success || typeof res.value.html !== 'string') {
    return { ok: false, error: res.value.message ||
      m('Не удалось загрузить детали подтверждения', 'Could not load confirmation details') };
  }
  return { ok: true, details: parseConfirmationDetailsHtml(res.value.html, confirmationId) };
};

type ConfirmationKey = { id: string; nonce: string };
type ConfirmationOp = 'allow' | 'cancel';

const mutateConfirmations = async (
  target: GuardTarget, items: ConfirmationKey[], op: ConfirmationOp, lang: AppLanguage,
  single: boolean, signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string }> => {
  const ctx = ensureIdentityContext(target);
  if (!ctx.ok) return { ok: false, error: ctx.error.message };
  const result = await requestMobileConf(target, lang, {
    path: single ? 'ajaxop' : 'multiajaxop',
    method: single ? 'GET' : 'POST',
    tag: op,
    mutate: true,
    identitySecret: ctx.identitySecret,
    addParams: (qs) => {
      qs.set('op', op);
      for (const item of items) {
        qs.append(single ? 'cid' : 'cid[]', item.id);
        qs.append(single ? 'ck' : 'ck[]', item.nonce);
      }
    },
  }, signal);
  if (!result.ok) return { ok: false, error: result.error.message };
  if (!result.value.success) {
    return { ok: false, error: result.value.message ||
      m('Steam отклонил операцию подтверждения', 'Steam rejected the confirmation action') };
  }
  return { ok: true };
};

export const respondConfirmation = (
  target: GuardTarget,
  item: ConfirmationKey,
  op: ConfirmationOp,
  lang: AppLanguage,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string }> =>
  queueMutation(target.id, () => mutateConfirmations(target, [item], op, lang, true, signal));

export const respondConfirmationsBatch = (
  target: GuardTarget,
  items: ConfirmationKey[],
  op: ConfirmationOp,
  lang: AppLanguage,
  signal?: AbortSignal,
): Promise<{ ok: true; processed: number } | { ok: false; processed: number; error: string }> =>
  queueMutation(target.id, async () => {
    let processed = 0;
    for (let start = 0; start < items.length; start += BATCH_CHUNK_SIZE) {
      const chunk = items.slice(start, start + BATCH_CHUNK_SIZE);
      const result = await mutateConfirmations(target, chunk, op, lang, items.length === 1, signal);
      if (!result.ok) return { ok: false, processed, error: result.error };
      processed += chunk.length;
    }
    return { ok: true, processed };
  });
