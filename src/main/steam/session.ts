import {
  EAuthSessionGuardType,
  EAuthTokenPlatformType,
  ESessionPersistence,
  LoginApprover,
  LoginSession,
} from 'steam-session';
import { m } from '../i18n';
import { generateSteamGuardCode, syncSteamTimeOffset } from './mafile';
import { inspectSteamJwt } from './token';

export interface SessionSuccess {
  refreshToken: string;
  accessToken?: string;
  steamId: string;
  accountName: string;
}

export type SessionError =
  | { kind: 'bad-credentials'; message: string }
  | { kind: 'rate-limited'; message: string }
  | { kind: 'cancelled' }
  | { kind: 'unknown'; message: string };

export type SessionResult = { ok: true; data: SessionSuccess } | { ok: false; error: SessionError };

interface GuardAction {
  type: EAuthSessionGuardType;
}

export interface AcquireTokenParams {
  login: string;
  password: string;
  sharedSecret: string | null;
  /** Optional cached MobileApp refresh token used to auto-approve DeviceConfirmation logins. */
  mobileRefreshToken?: string | null;
  platformType?: EAuthTokenPlatformType;
  onApprovingGuard?: () => void;
  askGuardCode?: (kind: 'totp' | 'email') => Promise<string | null>;
  signal?: AbortSignal;
}

const ERESULT_TWO_FACTOR_MISMATCH = 88;
const ERESULT_RATE_LIMIT = 84;

const failed = (message: string): SessionResult => ({
  ok: false,
  error: { kind: 'unknown', message },
});

const canceled: SessionResult = { ok: false, error: { kind: 'cancelled' } };

const getEresult = (err: unknown): number | undefined => {
  if (err && typeof err === 'object' && 'eresult' in err) {
    const val = (err as { eresult?: unknown }).eresult;
    return typeof val === 'number' ? val : undefined;
  }
  return undefined;
};

const extractSessionClientId = (session: LoginSession): string | null => {
  const internal = session as unknown as {
    _startSessionResponse?: { clientId?: string | number | bigint };
  };
  const cid = internal._startSessionResponse?.clientId;
  if (typeof cid === 'string' && /^\d+$/.test(cid)) return cid;
  if (typeof cid === 'number' || typeof cid === 'bigint') return String(cid);
  return null;
};

const tryAutoApproveDeviceConfirmation = async (
  session: LoginSession,
  sharedSecret: string,
  mobileRefreshToken: string,
  signal?: AbortSignal,
): Promise<boolean> => {
  const inspected = inspectSteamJwt(mobileRefreshToken);
  if (!inspected || !inspected.isRefresh || inspected.platform !== 'mobile') {
    return false;
  }
  const clientId = extractSessionClientId(session);
  if (!clientId) return false;
  if (signal?.aborted) return false;

  const mobileSession = new LoginSession(EAuthTokenPlatformType.MobileApp);
  mobileSession.refreshToken = mobileRefreshToken;
  await mobileSession.refreshAccessToken();
  if (signal?.aborted || !mobileSession.accessToken) return false;

  const approver = new LoginApprover(mobileSession.accessToken, sharedSecret);
  const probeUrl = `https://s.team/q/1/${clientId}`;
  let version = 1;
  try {
    const info = await approver.getAuthSessionInfo(probeUrl);
    if (typeof info.version === 'number' && info.version > 0) {
      version = info.version;
    }
  } catch {
    // Default version = 1 works for standard client credential confirmations.
  }
  if (signal?.aborted) return false;

  await approver.approveAuthSession({
    qrChallengeUrl: `https://s.team/q/${version}/${clientId}`,
    approve: true,
    persistence: ESessionPersistence.Persistent,
  });

  try {
    session.forcePoll();
  } catch {
    // Poll timer will pick it up on the next tick.
  }
  return true;
};

const submitTotpWithBoundaryRetry = async (
  session: LoginSession,
  sharedSecret: string,
  signal?: AbortSignal,
): Promise<void> => {
  const initialSync = await syncSteamTimeOffset(false);
  if (signal?.aborted) return;

  const tried = new Set<string>();
  const attempt = async (offsetSec: number): Promise<void> => {
    const code = generateSteamGuardCode(sharedSecret, Date.now(), offsetSec);
    if (tried.has(code)) {
      throw Object.assign(new Error('TwoFactorCodeMismatch'), {
        eresult: ERESULT_TWO_FACTOR_MISMATCH,
      });
    }
    tried.add(code);
    await session.submitSteamGuardCode(code);
  };

  try {
    await attempt(initialSync.offsetSec);
    return;
  } catch (err) {
    if (signal?.aborted) return;
    if (getEresult(err) !== ERESULT_TWO_FACTOR_MISMATCH) throw err;
  }

  // Re-sync clock with Steam and try the current, next (+30s), or previous (-30s) slot.
  const freshSync = await syncSteamTimeOffset(true);
  if (signal?.aborted) return;

  const candidateOffsets = [
    freshSync.offsetSec,
    freshSync.offsetSec + 30,
    freshSync.offsetSec - 30,
  ];
  let lastError: unknown;
  for (const offset of candidateOffsets) {
    if (signal?.aborted) return;
    const code = generateSteamGuardCode(sharedSecret, Date.now(), offset);
    if (tried.has(code)) continue;
    try {
      tried.add(code);
      await session.submitSteamGuardCode(code);
      return;
    } catch (err) {
      lastError = err;
      if (getEresult(err) !== ERESULT_TWO_FACTOR_MISMATCH) throw err;
    }
  }
  throw lastError ?? new Error('TwoFactorCodeMismatch');
};

export const acquireRefreshToken = async (params: AcquireTokenParams): Promise<SessionResult> => {
  const { signal } = params;
  if (signal?.aborted) return canceled;

  const platform = params.platformType ?? EAuthTokenPlatformType.SteamClient;
  const session = new LoginSession(
    platform,
    platform === EAuthTokenPlatformType.SteamClient ? { machineId: true } : undefined,
  );

  let finish!: (result: SessionResult) => void;
  let settled = false;
  const completion = new Promise<SessionResult>((resolve) => {
    finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
  });

  const onAuthenticated = () => {
    const { refreshToken, accessToken, steamID, accountName } = session;
    finish(
      refreshToken && steamID
        ? {
            ok: true,
            data: {
              refreshToken,
              ...(accessToken ? { accessToken } : {}),
              steamId: steamID.toString(),
              accountName: accountName || params.login,
            },
          }
        : failed(m('Steam не вернул refresh token', 'Steam did not return a refresh token')),
    );
  };
  const onTimeout = () =>
    finish(
      failed(m('Превышено время ожидания ответа от Steam', 'Timed out waiting for Steam')),
    );
  const onError = (err: unknown) => {
    const eresult = getEresult(err);
    const msg = err instanceof Error ? err.message : String(err);
    if (eresult === ERESULT_RATE_LIMIT || /RateLimit/i.test(msg)) {
      finish({
        ok: false,
        error: {
          kind: 'rate-limited',
          message: m(
            'Лимит запросов Steam — попробуйте позже',
            'Steam rate limit — try again later',
          ),
        },
      });
      return;
    }
    finish(failed(msg));
  };
  // steam-session 1.9.4 awaits this outside its poll error handler.
  const refreshAccessToken = session.refreshAccessToken.bind(session);
  session.refreshAccessToken = async () => {
    try {
      await refreshAccessToken();
    } catch (err) {
      if (settled) return;
      if (session.refreshToken && session.steamID) onAuthenticated();
      else onError(err);
    }
  };

  const onAbort = () => finish(canceled);
  const cancelPolling = () => {
    try {
      session.cancelLoginAttempt();
    } catch {}
  };

  session.on('authenticated', onAuthenticated);
  session.on('timeout', onTimeout);
  session.on('error', onError);
  signal?.addEventListener('abort', onAbort, { once: true });

  const startAndSubmit = async () => {
    let start: Awaited<ReturnType<LoginSession['startWithCredentials']>>;
    try {
      start = await session.startWithCredentials({
        accountName: params.login,
        password: params.password,
      });
    } catch (err) {
      if (settled) return;
      const eresult = getEresult(err);
      const msg = err instanceof Error ? err.message : String(err);
      if (eresult === 5 || /InvalidPassword|Invalid|password|credential/i.test(msg)) {
        finish({
          ok: false,
          error: {
            kind: 'bad-credentials',
            message: m('Неверный логин или пароль Steam', 'Invalid Steam login or password'),
          },
        });
      } else {
        onError(err);
      }
      return;
    } finally {
      // Processing a late start response can re-enable polling after cancellation.
      if (settled) cancelPolling();
    }
    if (settled || !start.actionRequired) return;

    const actions = (start.validActions ?? []) as GuardAction[];
    const has = (type: EAuthSessionGuardType) => actions.some((action) => action.type === type);
    const totp = has(EAuthSessionGuardType.DeviceCode);
    const deviceConfirm = has(EAuthSessionGuardType.DeviceConfirmation);
    const email = has(EAuthSessionGuardType.EmailCode);
    const emailConfirm = has(EAuthSessionGuardType.EmailConfirmation);

    if (totp && params.sharedSecret) {
      try {
        await submitTotpWithBoundaryRetry(session, params.sharedSecret, signal);
        return;
      } catch (err) {
        if (settled) return;
        // If DeviceConfirmation is also allowed and we have a mobile session, try auto-approving.
        if (deviceConfirm && params.mobileRefreshToken) {
          params.onApprovingGuard?.();
          const approved = await tryAutoApproveDeviceConfirmation(
            session,
            params.sharedSecret,
            params.mobileRefreshToken,
            signal,
          ).catch(() => false);
          if (approved || settled) return;
        }
        const detail = err instanceof Error ? err.message : String(err);
        finish(
          failed(
            m('Код Steam Guard отклонён (проверьте maFile): ', 'Steam Guard code rejected (check maFile): ') +
              detail,
          ),
        );
        return;
      } finally {
        if (settled) cancelPolling();
      }
    }

    if (!totp && deviceConfirm && params.sharedSecret && params.mobileRefreshToken) {
      params.onApprovingGuard?.();
      try {
        const approved = await tryAutoApproveDeviceConfirmation(
          session,
          params.sharedSecret,
          params.mobileRefreshToken,
          signal,
        );
        if (approved || settled) return;
      } catch {
        // Fall through to wait for manual approval or email fallback below.
      }
    }

    if (!totp && !email) {
      if (deviceConfirm) {
        params.onApprovingGuard?.();
        return;
      }
      if (emailConfirm) {
        finish(
          failed(
            m(
              'Требуется подтверждение входа по ссылке в письме',
              'Email link confirmation required',
            ),
          ),
        );
      }
      return;
    }

    const code = await params.askGuardCode?.(totp ? 'totp' : 'email');
    if (settled) return;
    if (!code) {
      finish(canceled);
      return;
    }
    try {
      await session.submitSteamGuardCode(code.trim().toUpperCase());
    } catch (err) {
      if (settled) return;
      const detail = err instanceof Error ? err.message : String(err);
      finish(
        failed(
          totp
            ? m('Код Steam Guard отклонён: ', 'Steam Guard code rejected: ') + detail
            : m('Код из письма отклонён: ', 'Email code rejected: ') + detail,
        ),
      );
    } finally {
      if (settled) cancelPolling();
    }
  };

  void startAndSubmit().catch((err) => {
    if (!settled) onError(err);
  });
  const result = await completion;
  signal?.removeEventListener('abort', onAbort);
  cancelPolling();
  session.removeListener('authenticated', onAuthenticated);
  session.removeListener('timeout', onTimeout);
  // Keep the error listener until the session is collected. Pending library calls can still emit.
  return result;
};
