import type { GuardPromptRequest } from '@shared/types';
import { Shield, X } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { useI18n } from '../i18n';

interface GuardCodePromptProps {
  request: GuardPromptRequest;
  onSubmit: (code: string) => void;
  onCancel: () => void;
}

export const GuardCodePrompt = ({ request, onSubmit, onCancel }: GuardCodePromptProps) => {
  const { l } = useI18n();
  const [code, setCode] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onCancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onCancel]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleaned = code.trim().toUpperCase();
    if (!cleaned) return;
    onSubmit(cleaned);
  };

  return (
    <div className="modal-backdrop guard-code-prompt">
      <form className="modal" role="dialog" aria-modal="true" aria-labelledby="steam-guard-code-title" style={{ maxWidth: 380 }} onSubmit={handleSubmit}>
        <div className="modal-header">
          <h2 id="steam-guard-code-title" className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Shield size={16} style={{ color: 'var(--indigo)' }} />
            <span>{l('Код Steam Guard', 'Steam Guard code')}</span>
          </h2>
          <button type="button" className="icon-btn" onClick={onCancel} aria-label={l('Отмена', 'Cancel')}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <p className="field-hint" style={{ fontSize: 13 }}>
            {request.kind === 'email'
              ? l(
                  `Введите код из письма для аккаунта ${request.login}:`,
                  `Enter the email verification code for ${request.login}:`,
                )
              : l(
                  `Введите 5-символьный код из мобильного Steam Guard для ${request.login}:`,
                  `Enter the 5-character Steam Guard mobile code for ${request.login}:`,
                )}
          </p>
          <input
            className="input"
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 18,
              letterSpacing: '0.2em',
              textAlign: 'center',
              textTransform: 'uppercase',
              height: 44,
            }}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            maxLength={8}
            placeholder="XXXXX"
            autoFocus
            spellCheck={false}
          />
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            {l('Отмена', 'Cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={!code.trim()}>
            {l('Подтвердить', 'Confirm')}
          </button>
        </div>
      </form>
    </div>
  );
};
