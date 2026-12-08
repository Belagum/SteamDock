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

const waitAuth = (session: LoginSession, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const onAbort = () => {
      try {
        session.cancelLoginAttempt();
      } catch {}
      reject(new Error('CANCELLED'));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener('abort', onAbort);

    session.on('authenticated', () => {
      cleanup();
      resolve();
    });
    session.on('timeout', () => {
      cleanup();
      reject(new Error(m('Превышено время ожидания ответа от Steam', 'Timed out waiting for Steam')));
    });
    session.on('error', (err) => {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });

export const acquireRefreshToken = async (params: AcquireTokenParams): Promise<SessionResult> => {
  const session = new LoginSession(EAuthTokenPlatformType.SteamClient, { machineId: true });

  let start: Awaited<ReturnType<LoginSession['startWithCredentials']>>;
  try {
    start = await session.startWithCredentials({
      accountName: params.login,
      password: params.password,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Invalid|password|credential/i.test(msg)) {
      return {
        ok: false,
        error: {
          kind: 'bad-credentials',
          message: m('Неверный логин или пароль Steam', 'Invalid Steam login or password'),
        },
      };
    }
    return { ok: false, error: { kind: 'unknown', message: msg } };
  }

  if (params.signal?.aborted) {
    try {
      session.cancelLoginAttempt();
    } catch {}
    return { ok: false, error: { kind: 'cancelled' } };
  }

  if (start.actionRequired) {
    const actions = (start.validActions ?? []) as GuardAction[];
    const has = (t: EAuthSessionGuardType) => actions.some((a) => a.type === t);

    if (has(EAuthSessionGuardType.DeviceCode)) {
      const code = params.sharedSecret
        ? generateSteamGuardCode(params.sharedSecret)
        : await params.askGuardCode?.('totp');
      if (!code) {
        try {
          session.cancelLoginAttempt();
        } catch {}
        return { ok: false, error: { kind: 'cancelled' } };
      }
      try {
        await session.submitSteamGuardCode(code.trim().toUpperCase());
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: {
            kind: 'unknown',
            message: m(`Код Steam Guard отклонён: ${detail}`, `Steam Guard code rejected: ${detail}`),
          },
        };
      }
    } else if (has(EAuthSessionGuardType.EmailCode)) {
      const code = await params.askGuardCode?.('email');
      if (!code) {
        try {
          session.cancelLoginAttempt();
        } catch {}
        return { ok: false, error: { kind: 'cancelled' } };
      }
      try {
        await session.submitSteamGuardCode(code.trim().toUpperCase());
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: {
            kind: 'unknown',
            message: m(`Код из письма отклонён: ${detail}`, `Email code rejected: ${detail}`),
          },
        };
      }
    } else if (has(EAuthSessionGuardType.DeviceConfirmation)) {
      // Wait for mobile app confirmation
    } else if (has(EAuthSessionGuardType.EmailConfirmation)) {
      return {
        ok: false,
        error: {
          kind: 'unknown',
          message: m(
            'Требуется подтверждение входа по ссылке в письме',
            'Email link confirmation required',
          ),
        },
      };
    }
  }

  try {
    await waitAuth(session, params.signal);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'CANCELLED') return { ok: false, error: { kind: 'cancelled' } };
    return { ok: false, error: { kind: 'unknown', message: msg } };
  }

  if (!session.refreshToken || !session.steamID) {
    return {
      ok: false,
      error: {
        kind: 'unknown',
        message: m('Steam не вернул refresh token', 'Steam did not return a refresh token'),
      },
    };
  }

  return {
    ok: true,
    data: {
      refreshToken: session.refreshToken,
      steamId: session.steamID.toString(),
      accountName: session.accountName || params.login,
    },
  };
};
