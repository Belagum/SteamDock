import type { GuardEntryView } from '@shared/types';
import { Eye, EyeOff, KeyRound, Loader2, X } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { useI18n } from '../../i18n';

interface GuardPromoteModalProps {
  entry: GuardEntryView;
  onClose: () => void;
  onPromoted: (accountId: string, label: string) => void;
}

export const GuardPromoteModal = ({
  entry,
  onClose,
  onPromoted,
}: GuardPromoteModalProps) => {
  const { l } = useI18n();
  const [login, setLogin] = useState(entry.login);
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [label, setLabel] = useState(entry.label);
  const [note, setNote] = useState(entry.note);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const res = await window.steamDock.guard.promoteStandalone({
        id: entry.id,
        login: login.trim(),
        secret: secret.trim(),
        label: label.trim() || undefined,
        note: note.trim(),
      });
      if (!res.ok) {
        setError(res.error);
        setBusy(false);
        return;
      }
      onPromoted(res.account.id, res.account.label);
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
      <form className="modal" role="dialog" aria-modal="true" aria-labelledby="guard-promote-title" style={{ maxWidth: 440 }} onSubmit={handleSubmit}>
        <div className="modal-header">
          <h2 id="guard-promote-title" className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <KeyRound size={15.5} style={{ color: 'var(--indigo)' }} />
            <span>{l('Добавить данные входа', 'Add sign-in credentials')}</span>
          </h2>
          <button type="button" className="icon-btn" onClick={onClose} disabled={busy} aria-label={l('Закрыть', 'Close')}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <p className="field-hint" style={{ fontSize: 12.5, lineHeight: 1.45 }}>
            {l(
              'Запись появится во вкладке «Токены» для входа в Steam в 1 клик, проверки CS2 и автоматических подтверждений. Привязанный .maFile сохранится.',
              'Adds this entry to the Tokens tab for one-click Steam login, CS2 checks, and confirmations while keeping the linked .maFile.',
            )}
          </p>
          <div className="field">
            <label className="field-label" htmlFor="promote-login">
              <span>{l('Логин Steam', 'Steam login')}</span>
            </label>
            <input
              id="promote-login"
              className="input"
              value={login}
              onChange={(e) => setLogin(e.target.value)}
              spellCheck={false}
              autoFocus={!entry.login}
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="promote-secret">
              <span>{l('Refresh Token (JWT) или пароль', 'Refresh Token (JWT) or password')}</span>
            </label>
            <div className="guard-secret-input">
              <input
                id="promote-secret"
                type={showSecret ? 'text' : 'password'}
                className="input"
                autoComplete="off"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder={l(
                  'Вставьте JWT-токен (eyAidHlwIjog...) или пароль Steam',
                  'Paste a JWT refresh token (eyAidHlwIjog...) or Steam password',
                )}
                spellCheck={false}
                autoFocus={Boolean(entry.login)}
                disabled={busy}
              />
              <button type="button" className="icon-btn"
                aria-label={showSecret ? l('Скрыть секрет', 'Hide secret') : l('Показать секрет', 'Show secret')}
                onClick={() => setShowSecret((visible) => !visible)}
              >
                {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="field">
              <label className="field-label" htmlFor="promote-label">
                <span>{l('Название', 'Label')}</span>
              </label>
              <input
                id="promote-label"
                className="input"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                maxLength={64}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="promote-note">
                <span>{l('Заметка', 'Note')}</span>
              </label>
              <input
                id="promote-note"
                className="input"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={64}
              />
            </div>
          </div>

          {error && <div className="form-error">{error}</div>}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            {l('Отмена', 'Cancel')}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || !secret.trim()}
          >
            {busy && <Loader2 size={13} className="spin" />}
            <span>{l('Сохранить аккаунт', 'Save account')}</span>
          </button>
        </div>
      </form>
    </div>
  );
};
