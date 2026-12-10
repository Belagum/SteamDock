import { randomUUID } from 'node:crypto';
import type {
  AddAuthenticatorStartResult,
  CancelPendingAuthenticatorResult,
  GuardFetchError,
  RemoveAuthenticatorResult,
  TransferChallengeResult,
  TwoFactorStatusView,
} from '@shared/types';
import { m } from '../i18n';
import {
  type GuardTarget, assertVaultWritable, getGuardTarget, saveGuardForEntry,
  steamIdMismatch, steamIdMismatchMessage,
} from '../store';
import {
  MOBILE_CLIENT_COOKIES,
  MOBILE_USER_AGENT,
  clearVolatileMobileToken,
  getVolatileMobileToken,
  guardSessionIdentityError,
  invalidateGuardSession,
  resolveMobileAccessToken,
  sendUnifiedRpc,
  withCmClient,
} from './guard-session';
import type { StoredGuardData } from './index';
import { inspectSteamJwt } from './token';
import {
  deriveDeviceId,
  generateSteamGuardCode,
  normalizeSecretToBase64,
  syncSteamTimeOffset,
} from './mafile';

const TWOFACTOR_API_BASE = 'https://api.steampowered.com/ITwoFactorService';
const HTTP_TIMEOUT_MS = 15_000;
const CM_TWO_FACTOR_METHODS = new Set([
  'AddAuthenticator', 'FinalizeAddAuthenticator', 'SendEmail', 'RemoveAuthenticator',
]);

const lifecycleLocks = new Set<string>();
const operationInProgress = () =>
  m('Операция с аутентификатором уже выполняется', 'An authenticator operation is already in progress');

const withLifecycleLock = <Args extends [GuardTarget, ...unknown[]], Result>(
  run: (...args: Args) => Promise<Result>,
  busy: () => Result,
) => async (...args: Args): Promise<Result> => {
  const id = args[0].id;
  if (lifecycleLocks.has(id)) return busy();
  lifecycleLocks.add(id);
  try {
    return await run(...args);
  } finally {
    lifecycleLocks.delete(id);
  }
};

const busyResult = () => ({ ok: false as const, error: operationInProgress() });
const errorMessage = (err: unknown) => err instanceof Error ? err.message : String(err);

interface RecoveryGuard {
  target: GuardTarget;
  guard: StoredGuardData;
}

const recoveryGuards = new Map<string, RecoveryGuard>();
export const getGuardRecovery = (recoveryToken: string): RecoveryGuard | undefined =>
  recoveryGuards.get(recoveryToken);

export const findGuardRecovery = (entryId: string) => {
  for (const [recoveryToken, item] of [...recoveryGuards].reverse()) {
    if (item.target.id === entryId) {
      return {
        recoveryToken,
        revocationCode: item.guard.revocationCode,
        pendingFinalize: Boolean(item.guard.pendingFinalize),
      };
    }
  }
  return null;
};

const saveIssuedGuard = async (target: GuardTarget, guard: StoredGuardData): Promise<string> => {
  const savedId = await saveGuardForEntry(target.id, guard, guard.steamId, {
    label: target.label, login: target.login, expected: target,
  });
  clearVolatileMobileToken(target.id);
  invalidateGuardSession(target.id);
  if (savedId !== target.id) invalidateGuardSession(savedId);
  return savedId;
};

const recoverIssuedGuard = (target: GuardTarget, guard: StoredGuardData, err: unknown) => {
  const recoveryToken = randomUUID();
  recoveryGuards.set(recoveryToken, { target, guard });
  return {
    ok: false as const,
    persistError: true as const,
    revocationCode: guard.revocationCode,
    recoveryAvailable: true as const,
    recoveryToken,
    error: m('Steam выдал ключи, но не удалось сохранить аутентификатор. Экспортируйте резервный maFile или повторите сохранение.',
      'Steam issued the secrets, but the authenticator could not be saved. Export a backup maFile or retry saving.') +
      ' ' + errorMessage(err),
  };
};

export const retryGuardRecovery = async (
  recoveryToken: string,
): Promise<{ ok: true; entryId: string } | { ok: false; error: string }> => {
  const recovery = getGuardRecovery(recoveryToken);
  if (!recovery) return { ok: false, error: m('Резервная запись не найдена', 'Recovery entry not found') };
  const save = withLifecycleLock(async (target: GuardTarget) => {
    try {
      if (steamIdMismatch(target.steamId, recovery.guard.steamId)) throw new Error(steamIdMismatchMessage());
      const entryId = await saveIssuedGuard(target, recovery.guard);
      recoveryGuards.delete(recoveryToken);
      return { ok: true as const, entryId };
    } catch (err) {
      return { ok: false as const, error: errorMessage(err) };
    }
  }, busyResult);
  return save(recovery.target);
};

const mobileTokenForGuard = async (target: GuardTarget, steamId: string): Promise<string | null> => {
  // Retain a token freshly acquired during the RPC as well as a previously stored token.
  const stored = await getGuardTarget(target.id).catch(() => null);
  const token = getVolatileMobileToken(target.id) ?? stored?.guard?.mobileRefreshToken;
  return token && !steamIdMismatch(steamId, inspectSteamJwt(token)?.steamId) ? token : null;
};

const combineSignal = (signal?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

const toBase64Secret = (val: unknown): string | null => {
  if (!val) return null;
  if (Buffer.isBuffer(val)) return val.length > 0 ? val.toString('base64') : null;
  if (val instanceof Uint8Array) {
    return val.length > 0 ? Buffer.from(val).toString('base64') : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    return normalizeSecretToBase64(trimmed) ?? trimmed;
  }
  return null;
};

const toStr = (val: unknown): string | null => {
  if (typeof val === 'string') return val.trim() || null;
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (typeof val === 'bigint') return String(val);
  return null;
};

const toNum = (val: unknown): number | null => {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && /^-?\d+$/.test(val.trim())) {
    const parsed = Number.parseInt(val.trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const callTwoFactorWebApi = async (
  method: string,
  accessToken: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ body: Record<string, unknown>; eresult: number; errorMessage?: string }> => {
  const url = `${TWOFACTOR_API_BASE}/${method}/v1/?access_token=${encodeURIComponent(accessToken)}`;
  const form = new URLSearchParams();
  if (Object.keys(payload).length > 0) {
    form.set('input_json', JSON.stringify(payload));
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
    return {
      body: {},
      eresult: 84,
      errorMessage: m('Лимит запросов Steam (HTTP 429)', 'Steam rate limit (HTTP 429)'),
    };
  }
  if (res.status === 401 || res.status === 403) {
    return {
      body: {},
      eresult: 15,
      errorMessage: `HTTP ${res.status}`,
    };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const eresultHeader = res.headers.get('x-eresult');
  const eresult = eresultHeader ? Number.parseInt(eresultHeader, 10) : 1;
  const errorMessage = res.headers.get('x-error_message') ?? undefined;
  const json = (await res.json().catch(() => ({}))) as { response?: Record<string, unknown> };
  return {
    body: json?.response ?? {},
    eresult: Number.isFinite(eresult) ? eresult : 1,
    errorMessage,
  };
};

type TwoFactorRpcOutcome =
  | { ok: true; body: Record<string, unknown>; steamId: string }
  | { ok: false; error: GuardFetchError; eresult?: number };

/**
 * Calls an `ITwoFactorService` RPC via MobileApp `access_token` first,
 * falling back to `steam-user` CM unified messaging (`TwoFactor.<Method>#1`) for SteamClient tokens.
 */
const callTwoFactorRpc = async (
  target: GuardTarget,
  method: string,
  buildPayload: (steamId: string) => Record<string, unknown>,
  signal?: AbortSignal,
): Promise<TwoFactorRpcOutcome> => {
  const mobRes = await resolveMobileAccessToken(target, { signal });
  if (mobRes.ok) {
    const { steamId } = mobRes.value;
    const identityError = guardSessionIdentityError(target, steamId);
    if (identityError) return { ok: false, error: identityError };
    try {
      const api = await callTwoFactorWebApi(
        method,
        mobRes.value.accessToken,
        buildPayload(steamId),
        signal,
      );
      if (api.eresult === 1) {
        return { ok: true, body: api.body, steamId };
      }
      if (api.eresult === 84) {
        return {
          ok: false,
          eresult: 84,
          error: {
            code: 'RATE_LIMITED',
            message: m(
              'Слишком много запросов к Steam — подождите и повторите позже',
              'Too many Steam requests — wait and try again later',
            ),
          },
        };
      }
      if (api.eresult === 15) {
        return {
          ok: false,
          eresult: 15,
          error: {
            code: 'NEEDS_MOBILE_SESSION',
            message: m(
              'Steam отклонил запрос (AccessDenied) — переподключите мобильную сессию',
              'Steam denied access (AccessDenied) — reconnect your mobile session',
            ),
          },
        };
      }
      return {
        ok: false,
        eresult: api.eresult,
        error: {
          code: 'STEAM_ERROR',
          message: api.errorMessage || `EResult ${api.eresult}`,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'STEAM_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  if (!CM_TWO_FACTOR_METHODS.has(method)) return mobRes;

  // Fallback to SteamClient CM connection (e.g. account added with client refresh token).
  const cmRes = await withCmClient(
    target,
    async (client, steamId) => {
      const rpc = await sendUnifiedRpc(client, `TwoFactor.${method}#1`, buildPayload(steamId));
      return { ...rpc, steamId };
    },
    signal,
  );

  if (!cmRes.ok) {
    return { ok: false, error: mobRes.error.code === 'NEEDS_MOBILE_SESSION' ? cmRes.error : mobRes.error };
  }
  const { body, eresult, errorMessage, steamId } = cmRes.value;
  if (eresult === 1) {
    return { ok: true, body, steamId };
  }
  if (eresult === 15) {
    return {
      ok: false,
      eresult: 15,
      error: {
        code: 'NEEDS_MOBILE_SESSION',
        message: m(
          'Эта операция требует мобильную сессию Steam (войдите один раз как MobileApp)',
          'This operation requires a Steam MobileApp session (sign in once as MobileApp)',
        ),
      },
    };
  }
  if (eresult === 84) {
    return {
      ok: false,
      eresult: 84,
      error: {
        code: 'RATE_LIMITED',
        message: m('Лимит запросов Steam — попробуйте позже', 'Steam rate limit — try again later'),
      },
    };
  }
  return {
    ok: false,
    eresult,
    error: { code: 'STEAM_ERROR', message: errorMessage || `EResult ${eresult}` },
  };
};

const describeAddStatus = (status: number): string => {
  switch (status) {
    case 2:
      return m(
        'Steam отклонил привязку (код 2). Проверьте, что к аккаунту привязан подтверждённый номер телефона или email.',
        'Steam rejected enrollment (status 2). Verify that a confirmed phone number or email is linked to this account.',
      );
    case 15:
      return m(
        'Доступ запрещён (код 15) — подключите мобильную сессию Steam.',
        'Access denied (status 15) — connect a Steam MobileApp session.',
      );
    case 29:
      return m(
        'На этом аккаунте уже включён мобильный аутентификатор Steam Guard.',
        'A Steam Guard mobile authenticator is already enabled on this account.',
      );
    case 84:
      return m(
        'Слишком много SMS-запросов (код 84) — подождите перед следующей попыткой.',
        'Too many SMS requests (status 84) — wait before trying again.',
      );
    case 92:
      return m(
        'К аккаунту не привязан подтверждённый номер телефона.',
        'No confirmed phone number is linked to this account.',
      );
    default:
      return m(`Ошибка Steam при привязке (код ${status})`, `Steam enrollment error (status ${status})`);
  }
};

export const queryTwoFactorStatus = async (
  target: GuardTarget,
  signal?: AbortSignal,
): Promise<{ ok: true; status: TwoFactorStatusView } | { ok: false; error: GuardFetchError }> => {
  const res = await callTwoFactorRpc(
    target,
    'QueryStatus',
    (steamId) => ({ steamid: steamId }),
    signal,
  );
  if (!res.ok) return { ok: false, error: res.error };

  const b = res.body;
  const state = toNum(b.state);
  if (state === null || !Number.isSafeInteger(state) || state < 0) {
    return {
      ok: false,
      error: { code: 'STEAM_ERROR', message: m('Steam не вернул статус аутентификатора', 'Steam did not return authenticator status') },
    };
  }
  const timeCreated = toNum(b.time_created);
  const timeTransferred = toNum(b.time_transferred);

  return {
    ok: true,
    status: {
      state,
      inactivationReason: toNum(b.inactivation_reason) ?? 0,
      authenticatorType: toNum(b.authenticator_type) ?? 0,
      authenticatorAllowed: Boolean(b.authenticator_allowed),
      steamguardScheme: toNum(b.steamguard_scheme) ?? 0,
      tokenGid: toStr(b.token_gid),
      emailValidated: Boolean(b.email_validated),
      deviceIdentifier: toStr(b.device_identifier),
      timeCreated: timeCreated && timeCreated > 0 ? timeCreated * 1000 : null,
      revocationAttemptsRemaining: toNum(b.revocation_attempts_remaining),
      classifiedAgent: toStr(b.classified_agent),
      timeTransferred: timeTransferred && timeTransferred > 0 ? timeTransferred * 1000 : null,
      version: toNum(b.version),
    },
  };
};

export const beginAddAuthenticator = withLifecycleLock(async (
  target: GuardTarget,
  signal?: AbortSignal,
): Promise<AddAuthenticatorStartResult> => {
  try {
    await assertVaultWritable();
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
  const sync = await syncSteamTimeOffset(false);
  const nowSec = Math.floor(Date.now() / 1000) + sync.offsetSec;
  let usedDeviceId = '';

  const res = await callTwoFactorRpc(
    target,
    'AddAuthenticator',
    (steamId) => {
      usedDeviceId = deriveDeviceId(steamId);
      return {
        steamid: steamId,
        authenticator_time: nowSec,
        authenticator_type: 1,
        device_identifier: usedDeviceId,
        sms_phone_id: '1',
        version: 2,
      };
    },
    signal,
  );

  if (!res.ok) {
    return {
      ok: false,
      error: res.error.message,
      errorCode: res.error.code,
      statusCode: res.eresult,
    };
  }

  const b = res.body;
  const status = toNum(b.status) ?? 0;
  const sharedSecret = toBase64Secret(b.shared_secret);

  if (status !== 1 || !sharedSecret) {
    return {
      ok: false,
      statusCode: status,
      error: describeAddStatus(status || 2),
    };
  }

  const revocationCode = toStr(b.revocation_code);
  const accountName = toStr(b.account_name) ?? target.login;
  const cachedMobileToken = await mobileTokenForGuard(target, res.steamId);

  const pendingGuard: StoredGuardData = {
    sharedSecret,
    identitySecret: toBase64Secret(b.identity_secret),
    deviceId: usedDeviceId || deriveDeviceId(res.steamId),
    revocationCode,
    serialNumber: toStr(b.serial_number),
    tokenGid: toStr(b.token_gid),
    secret1: toBase64Secret(b.secret_1),
    uri: toStr(b.uri),
    accountName,
    steamId: res.steamId || target.steamId,
    serverTime: toNum(b.server_time),
    status,
    pendingFinalize: true,
    mobileRefreshToken: cachedMobileToken,
    addedAt: Date.now(),
  };

  let savedId: string;
  try {
    savedId = await saveIssuedGuard(target, pendingGuard);
  } catch (err) {
    return recoverIssuedGuard(target, pendingGuard, err);
  }

  return {
    ok: true,
    statusCode: status,
    revocationCode,
    phoneNumberHint: toStr(b.phone_number_hint),
    accountName,
    steamId: res.steamId || target.steamId,
    entryId: savedId,
  };
}, busyResult);

export const sendAuthenticatorActivationEmail = withLifecycleLock(async (
  target: GuardTarget,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string }> => {
  const res = await callTwoFactorRpc(
    target,
    'SendEmail',
    (steamId) => ({
      steamid: steamId,
      email_type: 1,
      include_activation_code: true,
    }),
    signal,
  );
  return res.ok ? { ok: true } : { ok: false, error: res.error.message };
}, busyResult);

export const finalizeAddAuthenticator = withLifecycleLock(async (
  target: GuardTarget,
  activationCode: string,
  opts?: { validateSmsCode?: boolean },
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string; statusCode?: number }> => {
  const cleanCode = activationCode.trim();
  if (!cleanCode) {
    return {
      ok: false,
      error: m('Введите код активации из SMS или письма', 'Enter the SMS or email activation code'),
    };
  }
  const guard = target.guard;
  if (!guard?.pendingFinalize) {
    return {
      ok: false,
      error: m('Нет незавершённой привязки Guard', 'No pending Guard enrollment found'),
    };
  }

  const sync = await syncSteamTimeOffset(true);
  let clockOffset = sync.offsetSec;
  let slotShift = 0;
  const triedCodes = new Set<string>();

  for (let attempt = 0; attempt < 30; attempt++) {
    if (signal?.aborted) {
      return { ok: false, error: m('Операция отменена', 'Canceled') };
    }
    const nowMs = Date.now();
    const offset = clockOffset + slotShift;
    const totpCode = generateSteamGuardCode(guard.sharedSecret, nowMs, offset);
    if (triedCodes.has(totpCode)) {
      slotShift += 30;
      continue;
    }
    triedCodes.add(totpCode);

    const res = await callTwoFactorRpc(
      target,
      'FinalizeAddAuthenticator',
      (steamId) => ({
        steamid: steamId,
        authenticator_code: totpCode,
        authenticator_time: Math.floor(nowMs / 1000) + offset,
        activation_code: cleanCode,
        ...(opts?.validateSmsCode !== false ? { validate_sms_code: true } : {}),
      }),
      signal,
    );

    if (!res.ok) {
      return { ok: false, error: res.error.message, statusCode: res.eresult };
    }

    const b = res.body;
    const serverTime = toNum(b.server_time);
    if (serverTime && serverTime > 0) {
      clockOffset = serverTime - Math.floor(Date.now() / 1000);
    }

    const status = toNum(b.status) ?? 0;
    if (status === 89) {
      return {
        ok: false,
        statusCode: 89,
        error: m(
          'Неверный код активации (проверьте SMS или письмо)',
          'Invalid activation code (check your SMS or email)',
        ),
      };
    }
    if (status === 88 || b.want_more) {
      slotShift += 30;
      continue;
    }
    if (!b.success) {
      return {
        ok: false,
        statusCode: status,
        error: m(
          `Не удалось завершить привязку (код ${status})`,
          `Could not finalize enrollment (status ${status})`,
        ),
      };
    }
    // Success! Flip pendingFinalize off while preserving all secrets.
    const finalized: StoredGuardData = { ...guard };
    delete finalized.pendingFinalize;
    finalized.status = 1;
    finalized.steamId = res.steamId;
    finalized.mobileRefreshToken = await mobileTokenForGuard(target, res.steamId);
    try {
      await saveIssuedGuard(target, finalized);
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
    return { ok: true };
  }

  return {
    ok: false,
    error: m(
      'Не удалось синхронизировать код активации за 30 попыток — проверьте системное время',
      'Failed to finalize after 30 attempts — check system clock sync',
    ),
  };
}, busyResult);

export const removeAuthenticatorByRevocationCode = withLifecycleLock(async (
  target: GuardTarget,
  opts: {
    revocationCode?: string;
    useStoredRevocationCode?: boolean;
    targetScheme: 'email' | 'none';
    removeAllCookies: boolean;
  },
  signal?: AbortSignal,
): Promise<RemoveAuthenticatorResult> => {
  const code = (opts.useStoredRevocationCode === true ? target.guard?.revocationCode : opts.revocationCode)
    ?.trim().toUpperCase();
  if (!code) {
    return {
      ok: false,
      error: m('Введите код восстановления (R-код)', 'Enter the revocation code (R-code)'),
    };
  }

  // Valve RemoveAuthenticator steamguard_scheme: 1 = revert to Email Guard, 2 = remove Steam Guard.
  const scheme = opts.targetScheme === 'none' ? 2 : 1;

  const res = await callTwoFactorRpc(
    target,
    'RemoveAuthenticator',
    () => ({
      revocation_code: code,
      revocation_reason: 1,
      steamguard_scheme: scheme,
      remove_all_steamguard_cookies: opts.removeAllCookies,
    }),
    signal,
  );

  if (!res.ok) {
    return {
      ok: false,
      error: res.error.message,
      errorCode: res.error.code,
    };
  }

  const b = res.body;
  const remaining = toNum(b.revocation_attempts_remaining);
  if (!b.success) {
    return {
      ok: false,
      revocationAttemptsRemaining: remaining,
      error:
        remaining !== null
          ? m(
              `Неверный R-код. Осталось попыток: ${remaining}`,
              `Invalid revocation code. Attempts remaining: ${remaining}`,
            )
          : m(
              'Steam отклонил отключение аутентификатора (проверьте R-код)',
              'Steam rejected authenticator removal (check revocation code)',
            ),
    };
  }

  invalidateGuardSession(target.id);
  await saveGuardForEntry(target.id, null, res.steamId, { expected: target });
  clearVolatileMobileToken(target.id);
  return { ok: true, revocationAttemptsRemaining: remaining };
}, busyResult);

export const beginRemoveOrTransferChallenge = withLifecycleLock(async (
  target: GuardTarget,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string; errorCode?: GuardFetchError['code'] }> => {
  const res = await callTwoFactorRpc(
    target,
    'RemoveAuthenticatorViaChallengeStart',
    () => ({}),
    signal,
  );
  if (!res.ok) {
    return { ok: false, error: res.error.message, errorCode: res.error.code };
  }
  if (!res.body.success) {
    return {
      ok: false,
      error: m(
        'Steam не смог отправить SMS-код подтверждения — проверьте привязанный телефон',
        'Steam could not send an SMS challenge — check the linked phone number',
      ),
    };
  }
  return { ok: true };
}, busyResult);

export const finishRemoveOrTransferChallenge = withLifecycleLock(async (
  target: GuardTarget,
  opts: { smsCode: string; generateNewToken: boolean },
  signal?: AbortSignal,
): Promise<TransferChallengeResult> => {
  const smsCode = opts.smsCode.trim();
  if (!smsCode) {
    return { ok: false, error: m('Введите код из SMS', 'Enter the SMS code') };
  }

  try {
    await assertVaultWritable();
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
  const res = await callTwoFactorRpc(
    target,
    'RemoveAuthenticatorViaChallengeContinue',
    () => ({
      sms_code: smsCode,
      generate_new_token: opts.generateNewToken,
      version: 2,
    }),
    signal,
  );

  if (!res.ok) {
    return { ok: false, error: res.error.message, errorCode: res.error.code };
  }

  if (!res.body.success) {
    return {
      ok: false,
      error: m(
        'Неверный SMS-код или Steam отклонил операцию',
        'Invalid SMS code or Steam rejected the operation',
      ),
    };
  }

  const rep = res.body.replacement_token as Record<string, unknown> | undefined;
  const sharedSecret = rep ? toBase64Secret(rep.shared_secret) : null;
  if (!rep || !sharedSecret) {
    if (!opts.generateNewToken) {
      invalidateGuardSession(target.id);
      await saveGuardForEntry(target.id, null, res.steamId, { expected: target });
      clearVolatileMobileToken(target.id);
      return { ok: true, entryId: target.id };
    }
    return {
      ok: false,
      error: m(
        'Steam не вернул новый токен аутентификатора',
        'Steam did not return a replacement authenticator token',
      ),
    };
  }

  const steamId = toStr(rep.steamid) ?? res.steamId;
  const revocationCode = toStr(rep.revocation_code);
  const cachedMobileToken = await mobileTokenForGuard(target, steamId);

  const replacementGuard: StoredGuardData = {
    sharedSecret,
    identitySecret: toBase64Secret(rep.identity_secret),
    deviceId: steamId ? deriveDeviceId(steamId) : target.guard?.deviceId ?? null,
    revocationCode,
    serialNumber: toStr(rep.serial_number),
    tokenGid: toStr(rep.token_gid),
    secret1: toBase64Secret(rep.secret_1),
    uri: toStr(rep.uri),
    accountName: toStr(rep.account_name) ?? target.login,
    steamId,
    serverTime: toNum(rep.server_time),
    status: toNum(rep.status) ?? 1,
    mobileRefreshToken: cachedMobileToken,
    addedAt: Date.now(),
  };

  invalidateGuardSession(target.id);
  let savedId: string;
  try {
    if (steamIdMismatch(res.steamId, steamId)) throw new Error(steamIdMismatchMessage());
    savedId = await saveIssuedGuard(target, replacementGuard);
  } catch (err) {
    return recoverIssuedGuard(target, replacementGuard, err);
  }

  return {
    ok: true,
    revocationCode,
    steamId,
    entryId: savedId,
  };
}, busyResult);

export const cancelPendingAuthenticator = withLifecycleLock(async (
  target: GuardTarget,
  force: boolean,
  confirmedPcSteamId?: string,
): Promise<CancelPendingAuthenticatorResult> => {
  if (!target.guard?.pendingFinalize) return { ok: true };
  if (!force) {
    const status = await queryTwoFactorStatus(target);
    if (!status.ok) return { ok: false, reason: 'STATUS_UNKNOWN', error: status.error.message };
    if (status.status.state === 1) {
      return {
        ok: false, reason: 'ACTIVE_ON_STEAM',
        error: m('Аутентификатор уже включён в Steam. Сохраните maFile и R-код.',
          'The authenticator is already active on Steam. Save the maFile and R-code.'),
      };
    }
    if (status.status.state !== 0) {
      return {
        ok: false, reason: 'STATUS_UNKNOWN',
        error: m('Не удалось подтвердить, что аутентификатор отключён', 'Could not verify that the authenticator is inactive'),
      };
    }
  }
  try {
    await saveGuardForEntry(target.id, null, undefined, { expected: target, confirmedPcSteamId });
    invalidateGuardSession(target.id);
    clearVolatileMobileToken(target.id);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: 'STATUS_UNKNOWN', error: errorMessage(err) };
  }
}, () => ({ ...busyResult(), reason: 'STATUS_UNKNOWN' as const }));

const unlinkInactiveGuard = withLifecycleLock(async (
  target: GuardTarget,
  confirmedPcSteamId?: string,
): Promise<{ ok: true } | { ok: false; error: string }> => {
  await saveGuardForEntry(target.id, null, undefined, { expected: target, confirmedPcSteamId });
  invalidateGuardSession(target.id);
  clearVolatileMobileToken(target.id);
  return { ok: true };
}, busyResult);

export const unlinkGuardLocally = (target: GuardTarget, confirmedPcSteamId?: string) =>
  target.guard?.pendingFinalize
    ? cancelPendingAuthenticator(target, false, confirmedPcSteamId)
    : unlinkInactiveGuard(target, confirmedPcSteamId);
