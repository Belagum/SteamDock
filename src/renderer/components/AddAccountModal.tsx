import type { GuardEntryView, PickedMafileItem, SteamAccountView } from '@shared/types';
import { Check, FileKey2, FolderOpen, Shield, X } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import { MafilePickerField } from './MafilePickerField';
import { type LocalMafile, type MafileSelection, identifyMafiles, mafileImportErrors, mafileSource, mergeMafiles } from './mafileInput';
import { useMafilePicker } from './useMafilePicker';
import { useMafilePreview } from './useMafilePreview';

type Tab = 'token' | 'password' | 'bulk';

interface AddAccountModalProps {
  initialTab?: Tab;
  initialLogin?: string;
  editing?: SteamAccountView | null;
  standaloneGuards?: GuardEntryView[];
  onClose: () => void;
  onSaved: (message: string, keepOpen?: boolean) => void;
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
  standaloneGuards = [],
  onClose,
  onSaved,
}: AddAccountModalProps) => {
  const { l } = useI18n();
  const [tab, setTab] = useState<Tab>(editing ? editing.authKind : initialTab);
  const [label, setLabel] = useState(editing?.label ?? '');
  const [login, setLogin] = useState<string | null>(editing?.login ?? (initialLogin || null));
  const [secret, setSecret] = useState('');
  const [guard, setGuard] = useState('');
  const [pickedGuard, setPickedGuard] = useState<PickedMafileItem | null>(null);
  const guardPicker = useMafilePicker();
  const [guardFileName, setGuardFileName] = useState<string | null>(null);
  const [clearGuard, setClearGuard] = useState(false);
  const [autoLinkStandalone, setAutoLinkStandalone] = useState(true);
  const [note, setNote] = useState(editing?.note ?? '');
  const [bulkText, setBulkText] = useState('');
  const [bulkMafiles, setBulkMafiles] = useState<LocalMafile[]>([]);
  const bulkPicker = useMafilePicker();
  const [importUnmatchedStandalone, setImportUnmatchedStandalone] = useState(true);
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { info: textPreview } = useMafilePreview(pickedGuard ? '' : guard, setError);
  const guardPreview = pickedGuard?.preview ?? textPreview;
  const hasGuardInput = Boolean(pickedGuard || guard.trim());
  const suggestedLogin = guardPreview?.valid ? guardPreview.accountName : null;
  const displayLogin = login ?? suggestedLogin ?? '';

  const requestClose = useCallback(() => {
    if (busy || closing) return;
    setClosing(true);
    setTimeout(onClose, 135);
  }, [busy, closing, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') requestClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [requestClose]);

  const tabIndex = tab === 'token' ? 0 : tab === 'password' ? 1 : 2;

  const tokenPreview = useMemo(() => {
    if (tab !== 'token') return { steamId: null, login: null };
    return decodeSteamIdPreview(secret);
  }, [tab, secret]);

  const effectiveSteamId = tokenPreview.steamId ?? editing?.steamId ?? null;

  const matchedStandalone = useMemo(() => {
    if (hasGuardInput || (editing && editing.hasGuard && !clearGuard)) return null;
    if (standaloneGuards.length === 0) return null;
    if (effectiveSteamId) {
      const bySid = standaloneGuards.find((g) => g.steamId === effectiveSteamId);
      if (bySid) return bySid;
    }
    const lower = displayLogin.trim().toLowerCase();
    if (!lower) return null;
    return standaloneGuards.find((g) => g.login.trim().toLowerCase() === lower) ?? null;
  }, [hasGuardInput, editing, clearGuard, standaloneGuards, effectiveSteamId, displayLogin]);

  const handleTokenChange = (value: string) => {
    setSecret(value);
    const parsed = decodeSteamIdPreview(value);
    if (parsed.login && !displayLogin.trim()) {
      setLogin(parsed.login);
    }
  };

  const pickBulkMafiles = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await bulkPicker.pick(true);
      if (res.canceled) return;
      const incoming = identifyMafiles(res.files);
      setBulkMafiles((prev) => mergeMafiles(prev, incoming));
      if (res.errors.length > 0) setError(res.errors[0]!);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBulkDrop = async (e: React.DragEvent) => {
    const files = [...(e.dataTransfer.files ?? [])];
    if (files.length === 0) return;
    e.preventDefault();
    if (busy) return;

    setBusy(true);
    try {
      const added: MafileSelection[] = [];
      for (const file of files) {
        if (file.size > 512 * 1024) continue;
        const content = await file.text().catch(() => '');
        const preview = await window.steamDock.guard.preview(content);
        added.push({ name: file.name, content, preview });
      }
      const incoming = identifyMafiles(added);
      setBulkMafiles((prev) => mergeMafiles(prev, incoming));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);

    try {
      if (tab === 'bulk') {
        if (!bulkText.trim() && bulkMafiles.length === 0) {
          setError(
            l(
              'Вставьте хотя бы одну строку или прикрепите .maFile',
              'Paste at least one line or attach .maFile files',
            ),
          );
          return;
        }
        const res = await window.steamDock.accounts.bulkImport(bulkText, {
          ...(bulkMafiles.length > 0
            ? {
                mafiles: bulkMafiles.map((f) => ({ name: f.name, ...mafileSource(f) })),
                importUnmatchedAsStandalone: importUnmatchedStandalone,
              }
            : {}),
        });
        const totalOk = res.added + (res.linkedMafiles ?? 0) + (res.addedStandalone ?? 0);
        if (totalOk === 0) {
          setError(mafileImportErrors(res.mafileResults, res.errors) || l('Не удалось распознать строки', 'Could not parse any lines'));
          return;
        }
        const parts: string[] = [];
        if (res.added > 0) {
          parts.push(
            l(
              `аккаунтов: ${res.added}`,
              `${res.added} ${res.added === 1 ? 'account' : 'accounts'}`,
            ),
          );
        }
        if ((res.linkedMafiles ?? 0) > 0) {
          parts.push(l(`maFile привязано: ${res.linkedMafiles}`, `maFiles linked: ${res.linkedMafiles}`));
        }
        if ((res.addedStandalone ?? 0) > 0) {
          parts.push(l(`standalone Guard: ${res.addedStandalone}`, `standalone Guard: ${res.addedStandalone}`));
        }
        const extra =
          res.skipped > 0
            ? l(` (пропущено: ${res.skipped})`, ` (skipped: ${res.skipped})`)
            : '';
        const keepOpen = res.skipped > 0 || res.mafileResults.some((result) => !result.ok);
        if (keepOpen) {
          const importedFiles = new Set(bulkMafiles.filter((_, index) => res.mafileResults[index]?.ok).map((file) => file.id));
          setBulkMafiles((current) => current.filter((file) => !importedFiles.has(file.id)));
          const importedLines = new Set(res.importedLineIndices);
          setBulkText(bulkText.split(/\r?\n/).filter((_, index) => !importedLines.has(index)).join('\n'));
          setError(mafileImportErrors(res.mafileResults, res.errors));
        }
        const firstError = !keepOpen && res.errors[0] ? '. ' + res.errors[0] : '';
        onSaved(
          `${l('Импортировано', 'Imported')}: ${parts.join(', ')}${extra}${firstError}`,
          keepOpen,
        );
        return;
      }

      const rawGuard = guard.trim();
      const preview = guardPreview ?? (rawGuard ? await window.steamDock.guard.preview(rawGuard) : null);
      if ((rawGuard || guardFileName !== null) && !preview?.valid) {
        setError(l('Некорректный секрет Steam Guard', 'Invalid Steam Guard secret'));
        return;
      }

      const res = await window.steamDock.accounts.upsert({
        id: editing?.id,
        label: label.trim() || undefined,
        login: (login ?? preview?.accountName ?? '').trim(),
        secret: secret.trim(),
        guard: rawGuard || undefined,
        stagedId: pickedGuard?.stagedId,
        clearGuard,
        linkStandaloneGuardId:
          matchedStandalone && autoLinkStandalone
            ? matchedStandalone.id
            : matchedStandalone && !autoLinkStandalone
              ? null
              : undefined,
        note: note.trim(),
      });

      if (!res.ok) {
        setError(res.error);
        return;
      }

      const linkedNote = res.linkedStandaloneGuard
        ? l(' (привязан maFile из Guard)', ' (linked maFile from Guard)')
        : '';

      const preservedNote = res.preservedOldGuardAsStandalone
        ? l(
            ' Прежний .maFile сохранён как отдельная запись в Guard.',
            ' The previous .maFile was preserved as a standalone entry in Guard.',
          )
        : '';

      onSaved((editing
        ? l('Изменения сохранены', 'Changes saved')
        : l(`Аккаунт ${res.account.label} добавлен`, `Added ${res.account.label}`)) + linkedNote + preservedNote);
    } catch (err) {
      setError(err instanceof Error ? err.message : l('Неизвестная ошибка', 'Unknown error'));
    } finally {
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
      <form className="modal modal-wide" onSubmit={handleSubmit}>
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
              disabled={busy}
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
              disabled={busy}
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
              disabled={busy}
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

        <div className="modal-body modal-body-scroll">
          <div key={tab} className="tab-panel-anim">
            {tab === 'bulk' ? (
              <>
                <div
                  className="field"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => void handleBulkDrop(e)}
                >
                  <label className="field-label" htmlFor="bulk-input">
                    <span>{l('Аккаунты (по одному на строку)', 'Accounts (one per line)')}</span>
                    <button
                      type="button"
                      className="btn-ghost guard-picker-link"
                      disabled={busy}
                      onClick={() => void pickBulkMafiles()}
                    >
                      <FolderOpen size={11.5} />
                      <span>
                        {bulkMafiles.length > 0
                          ? l(`Файлы .maFile (${bulkMafiles.length})`, `.maFile files (${bulkMafiles.length})`)
                          : l('Прикрепить .maFile', 'Attach .maFile')}
                      </span>
                    </button>
                  </label>
                  <textarea
                    id="bulk-input"
                    className="textarea"
                    style={{ minHeight: 136 }}
                    value={bulkText}
                    disabled={busy}
                    onChange={(e) => setBulkText(e.target.value)}
                    placeholder={
                      'login:eyAidHlwIjoiSldUIi...\nlogin:eyAidHlwIjoiSldUIi...:shared_secret\nlogin2:password\nlogin3:password:shared_secret'
                    }
                    autoFocus
                    spellCheck={false}
                  />
                  <span className="field-hint">
                    {l(
                      'Форматы: login:token, login:token:shared_secret, login:password, login:password:shared_secret. Файлы .maFile можно перетащить сюда — они привяжутся по SteamID или логину.',
                      'Supports login:token, login:token:shared_secret, login:password, and login:password:shared_secret. Drop .maFile files here to auto-match by SteamID or login.',
                    )}
                  </span>
                </div>

                {bulkMafiles.length > 0 && (
                  <div className="guard-bulk-files">
                    {bulkMafiles.some((file) => file.preview.sessionTokenMismatch) && (
                      <span className="guard-picker-warn" role="status">
                        {l(
                          'Некоторые .maFile содержат токен сессии другого аккаунта Steam.',
                          'Some .maFile files contain a session token for a different Steam account.',
                        )}
                      </span>
                    )}
                    <div className="guard-bulk-files-head">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <FileKey2 size={13} style={{ color: 'var(--ok)' }} />
                        <span>
                          {l(
                            `Прикреплено .maFile: ${bulkMafiles.length}`,
                            `Attached .maFile files: ${bulkMafiles.length}`,
                          )}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="btn-ghost guard-picker-link"
                        disabled={busy}
                        onClick={() => {
                          bulkPicker.clear();
                          setBulkMafiles([]);
                        }}
                      >
                        {l('Очистить', 'Clear')}
                      </button>
                    </div>
                    <div className="guard-bulk-chips">
                      {bulkMafiles.map((f) => (
                        <span key={f.id} className="guard-cap-chip">
                          <span>{f.preview.accountName || f.name}</span>
                          <button
                            type="button"
                            className="guard-chip-x"
                            disabled={busy}
                            onClick={() => {
                              bulkPicker.remove(f.stagedId);
                              setBulkMafiles((prev) => prev.filter((x) => x.id !== f.id));
                            }}
                            aria-label={l('Убрать', 'Remove')}
                          >
                            <X size={10} />
                          </button>
                        </span>
                      ))}
                    </div>
                    <label className="guard-checkbox-row">
                      <input
                        type="checkbox"
                        checked={importUnmatchedStandalone}
                        disabled={busy}
                        onChange={(e) => setImportUnmatchedStandalone(e.target.checked)}
                      />
                      <span>
                        {l(
                          'Несовпавшие .maFile сохранить как standalone в разделе Guard',
                          'Save unmatched .maFile files as standalone in Guard',
                        )}
                      </span>
                    </label>
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="field">
                  <label className="field-label" htmlFor="acc-login">
                    <span>{l('Логин Steam', 'Steam login')}</span>
                  </label>
                  <input
                    id="acc-login"
                    className="input"
                    value={displayLogin}
                    disabled={busy}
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
                      style={{ minHeight: 68 }}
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
                          ? l(
                              'Оставьте пустым, чтобы не менять пароль',
                              'Leave blank to keep existing password',
                            )
                          : ''
                      }
                      autoComplete="off"
                    />
                  </div>
                )}

                <MafilePickerField
                  value={guard}
                  stagedId={pickedGuard?.stagedId}
                  fileName={guardFileName}
                  preview={guardPreview}
                  pickFile={() => guardPicker.pick(false)}
                  onReadingChange={setBusy}
                  disabled={busy}
                  onChange={(next, fileName) => {
                    if (typeof next === 'string') guardPicker.clear();
                    else if (pickedGuard?.stagedId !== next.stagedId) guardPicker.remove(pickedGuard?.stagedId);
                    setGuard(typeof next === 'string' ? next : '');
                    setPickedGuard(typeof next === 'string' ? null : next);
                    setGuardFileName(fileName);
                  }}
                  existingCapabilities={editing?.guardCapabilities ?? null}
                  clearExisting={clearGuard}
                  onClearExisting={setClearGuard}
                  expectedLogin={displayLogin}
                  expectedSteamId={effectiveSteamId}
                  compact
                />

                {tab === 'password' && (hasGuardInput || (editing?.hasGuard && !clearGuard)) && (
                  <span className="field-hint" style={{ marginTop: -4 }}>
                    {l(
                      'Коды Steam Guard и подтверждения входа будут подставляться автоматически при входе и проверках.',
                      'Steam Guard codes and login confirmations will be handled automatically during sign-in and checks.',
                    )}
                  </span>
                )}

                {matchedStandalone && (
                  <div className="guard-autolink-banner">
                    <Shield size={13.5} style={{ color: 'var(--ok)', flexShrink: 0 }} />
                    <span style={{ flex: 1 }}>
                      {l(
                        `Найден standalone maFile «${matchedStandalone.label}» в Guard`,
                        `Found standalone maFile "${matchedStandalone.label}" in Guard`,
                      )}
                    </span>
                    <label className="guard-checkbox-inline">
                      <input
                        type="checkbox"
                        checked={autoLinkStandalone}
                        onChange={(e) => setAutoLinkStandalone(e.target.checked)}
                      />
                      <span>{l('Привязать', 'Link')}</span>
                    </label>
                  </div>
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
