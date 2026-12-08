import { EAuthSessionGuardType, EAuthTokenPlatformType, LoginSession } from 'steam-session';
import { generateSteamGuardCode } from './mafile';
import { m } from '../i18n';

export interface SessionSuccess {
  refreshToken: string;
  steamId: string;
  accountName: string;
}

export type SessionError =
  | { kind: 'bad-credentials'; message: string }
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
  askGuardCode?: (kind: 'totp' | 'email') => Promise<string | null>;
  signal?: AbortSignal;
}

const failed = (message: string): SessionResult =>
  ({ ok: false, error: { kind: 'unknown', message } });

const canceled: SessionResult = { ok: false, error: { kind: 'cancelled' } };

export const acquireRefreshToken = async (params: AcquireTokenParams): Promise<SessionResult> => {
  const { signal } = params;
  if (signal?.aborted) return canceled;
  const session = new LoginSession(EAuthTokenPlatformType.SteamClient, { machineId: true });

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
    const { refreshToken, steamID, accountName } = session;
    finish(refreshToken && steamID
      ? { ok: true, data: { refreshToken, steamId: steamID.toString(), accountName: accountName || params.login } }
      : failed(m('Steam не вернул refresh token', 'Steam did not return a refresh token')));
  };
  const onTimeout = () => finish(failed(m('Превышено время ожидания ответа от Steam', 'Timed out waiting for Steam')));
  const onError = (err: unknown) => finish(failed(err instanceof Error ? err.message : String(err)));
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
      const msg = err instanceof Error ? err.message : String(err);
      if (/Invalid|password|credential/i.test(msg)) {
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
    const email = has(EAuthSessionGuardType.EmailCode);
    if (!totp && !email) {
      if (!has(EAuthSessionGuardType.DeviceConfirmation) && has(EAuthSessionGuardType.EmailConfirmation)) {
        finish(failed(m('Требуется подтверждение входа по ссылке в письме', 'Email link confirmation required')));
      }
      return;
    }

    const code = totp && params.sharedSecret
      ? generateSteamGuardCode(params.sharedSecret)
      : await params.askGuardCode?.(totp ? 'totp' : 'email');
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
      finish(failed(totp
        ? m('Код Steam Guard отклонён: ', 'Steam Guard code rejected: ') + detail
        : m('Код из письма отклонён: ', 'Email code rejected: ') + detail));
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
