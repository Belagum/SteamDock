import { Loader2, Smartphone, X } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { useI18n } from '../../i18n';

interface GuardConnectSessionModalProps {
  entryId: string;
  entryLabel: string;
  defaultLogin: string;
  hasGuardSecret: boolean;
  hasSavedPassword?: boolean;
  onClose: () => void;
  onConnected: (message: string) => void;
}

export const GuardConnectSessionModal = ({
  entryId,
  entryLabel,
  defaultLogin,
  hasGuardSecret,
  hasSavedPassword = false,
  onClose,
  onConnected,
}: GuardConnectSessionModalProps) => {
  const { l } = useI18n();
  const [tab, setTab] = useState<'password' | 'token'>('password');
  const [login, setLogin] = useState(defaultLogin);
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const handleCancel = () => {
    if (busy) {
      void window.steamDock.guard.cancelConnect();
      setBusy(false);
    } else {
      onClose();
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      if (tab === 'password') {
        const res = await window.steamDock.guard.connectSessionPassword({
          entryId,
          login: login.trim(),
          password,
        });
        if (!res.ok) {
          setError(res.error);
          setBusy(false);
          return;
        }
        onConnected(l('Мобильная сессия Steam подключена', 'Steam mobile session connected'));
        return;
      }

      const res = await window.steamDock.guard.connectSessionToken(entryId, token.trim());
      if (!res.ok) {
        setError(res.error);
        setBusy(false);
        return;
      }
      onConnected(
        res.platform === 'mobile'
          ? l('Мобильная сессия (MobileApp) подключена', 'MobileApp session connected')
          : l(
              `Токен (${res.platform}) сохранён для веб-подтверждений`,
              `Token (${res.platform}) saved for web confirmations`,
            ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <form className="modal" style={{ maxWidth: 440 }} onSubmit={handleSubmit}>
        <div className="modal-header">
          <h2 className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Smartphone size={16} style={{ color: 'var(--indigo)' }} />
            <span>{l(`Мобильная сессия: ${entryLabel}`, `Mobile session: ${entryLabel}`)}</span>
          </h2>
          <button type="button" className="icon-btn" onClick={handleCancel}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-tabs cols-2" role="tablist">
          <span
            className="modal-tab-thumb"
            style={{ transform: `translateX(${tab === 'password' ? 0 : 100}%)` }}
            aria-hidden="true"
          />
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'password'}
            className={`modal-tab ${tab === 'password' ? 'active' : ''}`}
            onClick={() => {
              setTab('password');
              setError(null);
            }}
          >
            {l('По паролю', 'Password')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'token'}
            className={`modal-tab ${tab === 'token' ? 'active' : ''}`}
            onClick={() => {
              setTab('token');
              setError(null);
            }}
          >
            {l('Вставить JWT', 'Paste JWT')}
          </button>
        </div>

        <div className="modal-body">
          {tab === 'password' ? (
            <>
              <p className="field-hint" style={{ fontSize: 12.5, lineHeight: 1.45 }}>
                {l(
                  'Одноразовый вход как Steam MobileApp. Сохраняется только зашифрованный мобильный refresh-токен — ваш основной токен входа не изменится.',
                  'One-time sign-in as Steam MobileApp. Only the encrypted mobile refresh token is cached — your primary login token stays unchanged.',
                )}
              </p>
              <div className="field">
                <label className="field-label" htmlFor="mob-login">
                  <span>{l('Логин Steam', 'Steam login')}</span>
                </label>
                <input
                  id="mob-login"
                  className="input"
                  value={login}
                  onChange={(e) => setLogin(e.target.value)}
                  disabled={busy}
                  spellCheck={false}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="mob-pass">
                  <span>{l('Пароль', 'Password')}</span>
                </label>
                <input
                  id="mob-pass"
                  type="password"
                  className="input"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={busy}
                  autoFocus
                  placeholder={
                    hasSavedPassword
                      ? l('Оставьте пустым — используется сохранённый пароль', 'Leave blank to use saved password')
                      : ''
                  }
                />
              </div>
              {hasGuardSecret && (
                <span className="field-hint">
                  {l(
                    'Код Steam Guard подставится автоматически из привязанного maFile.',
                    'Steam Guard code will be filled automatically from the linked maFile.',
                  )}
                </span>
              )}
            </>
          ) : (
            <div className="field">
              <label className="field-label" htmlFor="mob-jwt">
                <span>Steam Refresh Token (JWT)</span>
              </label>
              <textarea
                id="mob-jwt"
                className="textarea"
                style={{ minHeight: 96 }}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="eyAidHlwIjogIkpXVCIsICJhbGciOiAiRWREU0EiIH0..."
                disabled={busy}
                autoFocus
                spellCheck={false}
              />
              <span className="field-hint">
                {l(
                  'Для push-входов, QR и привязки/снятия Guard нужен токен с аудиторией mobile. Токен web/client подойдёт для подтверждений трейдов и маркета.',
                  'Push logins, QR, and Guard enrollment require a token with audience mobile. Web/client tokens work for trade & market confirmations.',
                )}
              </span>
            </div>
          )}

          {error && <div className="form-error">{error}</div>}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={handleCancel}>
            {l('Отмена', 'Cancel')}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              busy ||
              (tab === 'password'
                ? !login.trim() || (!password && !hasSavedPassword)
                : !token.trim())
            }
          >
            {busy && <Loader2 size={13} className="spin" />}
            <span>{busy ? l('Подключение…', 'Connecting…') : l('Подключить', 'Connect')}</span>
          </button>
        </div>
      </form>
    </div>
  );
};
