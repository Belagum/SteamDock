import type { SteamAccountView } from '@shared/types';
import { Check, X } from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { useI18n } from '../i18n';

type Tab = 'token' | 'password' | 'bulk';

interface AddAccountModalProps {
  initialTab?: Tab;
  initialLogin?: string;
  editing?: SteamAccountView | null;
  onClose: () => void;
  onSaved: (message: string) => void;
}

const JWT_ANY_RE = /[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g;

const decodeB64UrlJson = (segment: string): Record<string, unknown> | null => {
  try {
    const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const parsed: unknown = JSON.parse(atob(b64 + pad));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const decodeSteamIdPreview = (raw: string): { steamId: string | null; login: string | null } => {
  const trimmed = raw.trim();
  const matches = [...trimmed.matchAll(JWT_ANY_RE)];
  for (const m of matches) {
    const token = m[0];
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1]) continue;
    const header = decodeB64UrlJson(parts[0]);
    if (!header || (typeof header.typ !== 'string' && typeof header.alg !== 'string')) continue;
    const payload = decodeB64UrlJson(parts[1]);
    const sub = typeof payload?.sub === 'string' && /^\d{17}$/.test(payload.sub) ? payload.sub : null;
    const prefixIdx = m.index ?? 0;
    const rawPrefix = trimmed
      .slice(0, prefixIdx)
      .replace(/[:;|\-\s]+$/g, '')
      .trim();
    const login = rawPrefix && !/\s/.test(rawPrefix) && rawPrefix.length <= 64 ? rawPrefix : null;
    if (sub) return { steamId: sub, login };
  }
  return { steamId: null, login: null };
};

export const AddAccountModal = ({
  initialTab = 'token',
  initialLogin = '',
  editing = null,
  onClose,
  onSaved,
}: AddAccountModalProps) => {
  const { l } = useI18n();
  const [tab, setTab] = useState<Tab>(editing ? editing.authKind : initialTab);
  const [label, setLabel] = useState(editing?.label ?? '');
  const [login, setLogin] = useState(editing?.login ?? initialLogin);
  const [secret, setSecret] = useState('');
  const [guard, setGuard] = useState('');
  const [clearGuard, setClearGuard] = useState(false);
  const [note, setNote] = useState(editing?.note ?? '');
  const [bulkText, setBulkText] = useState('');
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requestClose = () => {
    if (busy || closing) return;
    setClosing(true);
    setTimeout(onClose, 135);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') requestClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, closing]);

  const tabIndex = tab === 'token' ? 0 : tab === 'password' ? 1 : 2;

  const tokenPreview = useMemo(() => {
    if (tab !== 'token') return { steamId: null, login: null };
    return decodeSteamIdPreview(secret);
  }, [tab, secret]);

  const handleTokenChange = (value: string) => {
    setSecret(value);
    const parsed = decodeSteamIdPreview(value);
    if (parsed.login && !login.trim()) {
      setLogin(parsed.login);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);

    try {
      if (tab === 'bulk') {
        if (!bulkText.trim()) {
          setError(l('Вставьте хотя бы одну строку', 'Paste at least one line'));
          setBusy(false);
          return;
        }
        const res = await window.steamDock.accounts.bulkImport(bulkText);
        if (res.added === 0) {
          setError(res.errors[0] ?? l('Не удалось распознать строки', 'Could not parse any lines'));
          setBusy(false);
          return;
        }
        const extra =
          res.skipped > 0
            ? l(` (пропущено: ${res.skipped})`, ` (skipped: ${res.skipped})`)
            : '';
        const firstError = res.errors[0] ? '. ' + res.errors[0] : '';
        onSaved(
          l(
            `Добавлено аккаунтов: ${res.added}${extra}${firstError}`,
            `Imported ${res.added} ${res.added === 1 ? 'account' : 'accounts'}${extra}${firstError}`,
          ),
        );
        return;
      }

      const res = await window.steamDock.accounts.upsert({
        id: editing?.id,
        label: label.trim() || undefined,
        login: login.trim(),
        secret: secret.trim(),
        guard: tab === 'password' ? guard.trim() : undefined,
        clearGuard: tab === 'password' ? clearGuard : undefined,
        note: note.trim(),
      });

      if (!res.ok) {
        setError(res.error);
        setBusy(false);
        return;
      }

      onSaved(
        editing
          ? l('Изменения сохранены', 'Changes saved')
          : l(`Аккаунт ${res.account.label} добавлен`, `Added ${res.account.label}`),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : l('Неизвестная ошибка', 'Unknown error'));
      setBusy(false);
    }
  };

  return (
    <div
      className={`modal-backdrop ${closing ? 'closing' : ''}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <form className="modal" onSubmit={handleSubmit}>
        <div className="modal-header">
          <h2 className="modal-title">
            {editing
              ? l(`Редактирование: ${editing.label}`, `Edit: ${editing.label}`)
              : l('Добавить аккаунт Steam', 'Add Steam account')}
          </h2>
          <button type="button" className="icon-btn" onClick={requestClose} disabled={busy}>
            <X size={16} />
          </button>
        </div>

        {!editing && (
          <div className="modal-tabs" role="tablist">
            <span
              className="modal-tab-thumb"
              style={{ transform: `translateX(${tabIndex * 100}%)` }}
              aria-hidden="true"
            />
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
              {l('По токену', 'Token')}
            </button>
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
              {l('Логин и пароль', 'Password')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'bulk'}
              className={`modal-tab ${tab === 'bulk' ? 'active' : ''}`}
              onClick={() => {
                setTab('bulk');
                setError(null);
              }}
            >
              {l('Списком', 'Bulk')}
            </button>
          </div>
        )}

        <div className="modal-body">
          <div key={tab} className="tab-panel-anim">
          {tab === 'bulk' ? (
            <div className="field">
              <label className="field-label" htmlFor="bulk-input">
                <span>{l('Аккаунты (по одному на строку)', 'Accounts (one per line)')}</span>
              </label>
              <textarea
                id="bulk-input"
                className="textarea"
                style={{ minHeight: 150 }}
                value={bulkText}
                onChange={(e) => setBulkText(e.target.value)}
                placeholder={'login:eyAidHlwIjoiSldUIi...\nlogin2:password\nlogin3:password:shared_secret'}
                autoFocus
                spellCheck={false}
              />
              <span className="field-hint">
                {l(
                  'Поддерживаются форматы login:token, login:password и login:password:shared_secret.',
                  'Supports login:token, login:password, and login:password:shared_secret.',
                )}
              </span>
            </div>
          ) : (
            <>
              <div className="field">
                <label className="field-label" htmlFor="acc-login">
                  <span>{l('Логин Steam', 'Steam login')}</span>
                </label>
                <input
                  id="acc-login"
                  className="input"
                  value={login}
                  onChange={(e) => setLogin(e.target.value)}
                  placeholder={l('например, player_one', 'e.g. player_one')}
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                />
              </div>

              {tab === 'token' ? (
                <div className="field">
                  <label className="field-label" htmlFor="acc-token">
                    <span>Steam Refresh Token (JWT)</span>
                  </label>
                  <textarea
                    id="acc-token"
                    className="textarea"
                    value={secret}
                    onChange={(e) => handleTokenChange(e.target.value)}
                    placeholder={
                      editing
                        ? l(
                            'Оставьте пустым, чтобы не менять сохранённый токен',
                            'Leave blank to keep existing token',
                          )
                        : l(
                            'Вставьте токен eyAidHlwIjoiSldUIi... или строку login:token',
                            'Paste eyAidHlwIjoiSldUIi... or login:token',
                          )
                    }
                    spellCheck={false}
                  />
                  {tokenPreview.steamId && (
                    <div className="detected-pill">
                      <Check size={13} />
                      <span>SteamID64: {tokenPreview.steamId}</span>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <div className="field">
                    <label className="field-label" htmlFor="acc-pass">
                      <span>{l('Пароль', 'Password')}</span>
                    </label>
                    <input
                      id="acc-pass"
                      type="password"
                      className="input"
                      value={secret}
                      onChange={(e) => setSecret(e.target.value)}
                      placeholder={
                        editing
                          ? l('Оставьте пустым, чтобы не менять пароль', 'Leave blank to keep existing password')
                          : ''
                      }
                      autoComplete="off"
                    />
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="acc-guard">
                      <span>{l('Steam Guard (необязательно)', 'Steam Guard (optional)')}</span>
                      {editing?.hasGuard && !clearGuard && (
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ fontSize: 11.5, padding: '2px 6px', borderRadius: 4 }}
                          onClick={() => setClearGuard(true)}
                        >
                          {l('Отвязать Guard', 'Unlink Guard')}
                        </button>
                      )}
                    </label>
                    <textarea
                      id="acc-guard"
                      className="textarea"
                      style={{ minHeight: 64 }}
                      value={guard}
                      onChange={(e) => {
                        setGuard(e.target.value);
                        if (e.target.value) setClearGuard(false);
                      }}
                      placeholder={
                        editing?.hasGuard && !clearGuard
                          ? l(
                              'Steam Guard уже привязан. Вставьте новый maFile для замены.',
                              'Steam Guard is linked. Paste a new maFile to replace it.',
                            )
                          : l(
                              'Вставьте maFile (JSON) или shared_secret',
                              'Paste maFile (JSON) or shared_secret',
                            )
                      }
                      spellCheck={false}
                    />
                  </div>
                </>
              )}

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div className="field">
                  <label className="field-label" htmlFor="acc-label">
                    <span>{l('Название', 'Label')}</span>
                  </label>
                  <input
                    id="acc-label"
                    className="input"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder={l('По умолчанию = логин', 'Defaults to login')}
                    maxLength={64}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="acc-note">
                    <span>{l('Заметка', 'Note')}</span>
                  </label>
                  <input
                    id="acc-note"
                    className="input"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={l('например, CS2 / основа', 'e.g. CS2 / main')}
                    maxLength={64}
                  />
                </div>
              </div>
            </>
          )}
          </div>

          {error && <div className="form-error">{error}</div>}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={requestClose} disabled={busy}>
            {l('Отмена', 'Cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {tab === 'bulk'
              ? l('Импортировать', 'Import')
              : editing
                ? l('Сохранить', 'Save')
                : l('Добавить', 'Add')}
          </button>
        </div>
      </form>
    </div>
  );
};
