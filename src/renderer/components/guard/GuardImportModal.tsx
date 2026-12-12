import type {
  GuardEntryView,
  MafileImportRequestItem,
  PcSteamAccountView,
  SteamAccountView,
} from '@shared/types';
import { Check, FileKey2, FolderOpen, Link2, Loader2, Upload, X } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { type MafileSelection, identifyMafiles, mafileImportErrors, mafileSource, mergeMafiles } from '../mafileInput';
import { useMafilePicker } from '../useMafilePicker';
import { useMafilePreview } from '../useMafilePreview';

interface GuardImportModalProps {
  accounts: SteamAccountView[];
  pcAccounts?: PcSteamAccountView[];
  entries: GuardEntryView[];
  /** Optional target account, PC account (`pc:<steamId>`), or standalone guard ID to attach/replace directly. */
  targetId?: string | null;
  targetLabel?: string | null;
  targetLogin?: string | null;
  targetSteamId?: string | null;
  initialTab?: 'files' | 'paste';
  initialFiles?: MafileSelection[];
  onClose: () => void;
  onImported: (message: string, firstEntryId?: string, keepOpen?: boolean) => void;
}

const stripExt = (name: string) => name.replace(/\.(mafile|json)$/i, '').trim().toLowerCase();

export const GuardImportModal = ({
  accounts,
  pcAccounts = [],
  entries,
  targetId = null,
  targetLabel = null,
  targetLogin = null,
  targetSteamId = null,
  initialTab = 'files',
  initialFiles = [],
  onClose,
  onImported,
}: GuardImportModalProps) => {
  const { l } = useI18n();
  const [tab, setTab] = useState<'files' | 'paste'>(initialTab);
  const [files, setFiles] = useState(() => mergeMafiles([], identifyMafiles(initialFiles)));
  const picker = useMafilePicker();
  const [replaceExisting, setReplaceExisting] = useState(Boolean(targetId));
  const [pasteText, setPasteText] = useState('');
  const [pasteName, setPasteName] = useState('');
  const [pasteTargetId, setPasteTargetId] = useState<string>(targetId ?? '');
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { info: pastePreview } = useMafilePreview(pasteText, setError);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const matchLabelFor = useCallback(
    (file: MafileSelection): { text: string; tone: 'ok' | 'warn' | 'muted' } => {
      if (!file.preview.valid) {
        return { text: l('Неверный формат', 'Invalid file'), tone: 'warn' };
      }
      if (file.preview.sessionTokenMismatch) {
        return { text: l('Токен сессии другого аккаунта', 'Session token belongs to another account'), tone: 'warn' };
      }
      if (targetId && targetLabel) {
        return { text: `${l('Заменить', 'Attach to')}: ${targetLabel}`, tone: 'ok' };
      }
      const p = file.preview;
      const base = stripExt(file.name);
      const matchedAcc = accounts.find(
        (a) =>
          (p.steamId && a.steamId === p.steamId) ||
          (p.accountName && a.login.toLowerCase() === p.accountName.toLowerCase()) ||
          (/^\d{17}$/.test(base) && a.steamId === base),
      );
      if (matchedAcc) {
        if (matchedAcc.hasGuard) {
          return {
            text: replaceExisting
              ? `${l('Заменит', 'Replace')}: ${matchedAcc.label}`
              : `${l('Уже есть Guard', 'Already linked')}: ${matchedAcc.label}`,
            tone: replaceExisting ? 'ok' : 'warn',
          };
        }
        return { text: `${l('Привяжется к', 'Links to')}: ${matchedAcc.label}`, tone: 'ok' };
      }
      const matchedSg = entries.find(
        (e) =>
          e.source === 'standalone' &&
          ((p.steamId && e.steamId === p.steamId) ||
            (p.accountName && e.login.toLowerCase() === p.accountName.toLowerCase())),
      );
      if (matchedSg) {
        return {
          text: replaceExisting
            ? `${l('Обновит standalone', 'Update standalone')}: ${matchedSg.label}`
            : `${l('Уже в Guard', 'Already in Guard')}: ${matchedSg.label}`,
          tone: replaceExisting ? 'ok' : 'warn',
        };
      }
      const matchedPc = pcAccounts.find(
        (pc) =>
          (p.steamId && pc.steamId === p.steamId) ||
          (p.accountName && pc.login.toLowerCase() === p.accountName.toLowerCase()) ||
          (/^\d{17}$/.test(base) && pc.steamId === base) ||
          (base && pc.login.toLowerCase() === base),
      );
      if (matchedPc) {
        return {
          text: matchedPc.hasSavedSession
            ? `${l('На ПК · сессия', 'On PC · session')}: ${matchedPc.personaName || matchedPc.login}`
            : `${l('На ПК', 'On PC')}: ${matchedPc.personaName || matchedPc.login}`,
          tone: 'ok',
        };
      }
      return { text: l('Новый standalone', 'New standalone'), tone: 'muted' };
    },
    [accounts, entries, l, pcAccounts, replaceExisting, targetId, targetLabel],
  );

  const pickFiles = async () => {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const res = await picker.pick(!targetId);
      if (res.canceled) return;
      const incoming = identifyMafiles(res.files);
      if (incoming.length > 0) {
        if (targetId && files[0]?.stagedId !== incoming[0]?.stagedId) picker.remove(files[0]?.stagedId);
        setFiles((prev) => targetId ? incoming.slice(0, 1) : mergeMafiles(prev, incoming));
      }
      if (res.errors.length > 0) setError(res.errors[0]!);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (busy) return;
    setError(null);

    setBusy(true);
    try {
      const dropped = [...(e.dataTransfer.files ?? [])];
      if (targetId && dropped.length > 1) {
        setError(l('Для привязки к аккаунту выберите один .maFile', 'Choose one .maFile to attach to this account'));
        return;
      }
      const loaded: MafileSelection[] = [];
      for (const f of dropped) {
        if (f.size > 512 * 1024) continue;
        const content = await f.text().catch(() => '');
        const preview = await window.steamDock.guard.preview(content);
        loaded.push({ name: f.name, content, preview });
      }
      const incoming = identifyMafiles(loaded);
      if (incoming.length > 0) {
        if (targetId) picker.clear();
        setFiles((prev) => targetId ? incoming.slice(0, 1) : mergeMafiles(prev, incoming));
      }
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
      let items: MafileImportRequestItem[];
      if (tab === 'files') {
        if (!files.some((f) => f.preview.valid)) {
          setError(l('Выберите хотя бы один корректный .maFile', 'Select at least one valid .maFile'));
          return;
        }
        items = files.map((f) => ({
          name: f.name,
          ...mafileSource(f),
          ...(targetId ? { targetAccountId: targetId } : {}),
          ...(targetLogin ? { targetLogin } : {}),
          ...(targetSteamId ? { targetSteamId } : {}),
          ...(targetLabel ? { targetLabel } : {}),
          mode: replaceExisting ? 'replace' : 'auto',
        }));
      } else {
        const trimmed = pasteText.trim();
        const preview = trimmed ? pastePreview ?? await window.steamDock.guard.preview(trimmed) : null;
        if (!preview?.valid) {
          setError(
            l(
              'Вставьте корректный maFile JSON, otpauth:// URI или shared_secret',
              'Paste a valid maFile JSON, otpauth:// URI, or shared_secret',
            ),
          );
          return;
        }
        const chosenPc = pasteTargetId.startsWith('pc:')
          ? pcAccounts.find((pc) => `pc:${pc.steamId}` === pasteTargetId)
          : undefined;
        items = [
          {
            name: pasteName.trim() || preview.accountName || undefined,
            content: trimmed,
            ...(pasteTargetId ? { targetAccountId: pasteTargetId } : {}),
            ...(chosenPc
              ? {
                  targetLogin: chosenPc.login,
                  targetSteamId: chosenPc.steamId,
                  targetLabel: chosenPc.personaName || chosenPc.login,
                }
              : targetLogin || targetSteamId || targetLabel
                ? {
                    ...(targetLogin ? { targetLogin } : {}),
                    ...(targetSteamId ? { targetSteamId } : {}),
                    ...(targetLabel ? { targetLabel } : {}),
                  }
                : {}),
            mode: replaceExisting || Boolean(pasteTargetId) ? 'replace' : 'auto',
          },
        ];
      }

      const res = await window.steamDock.guard.import(items);
      const total = res.linked + res.addedStandalone + res.replaced;
      if (total === 0) {
        setError(mafileImportErrors(res.mafileResults, res.errors) || l('Ничего не импортировано', 'Nothing was imported'));
        return;
      }
      const parts: string[] = [];
      if (res.linked > 0) parts.push(l(`привязано: ${res.linked}`, `linked: ${res.linked}`));
      if (res.replaced > 0) parts.push(l(`обновлено: ${res.replaced}`, `updated: ${res.replaced}`));
      if (res.addedStandalone > 0) {
        parts.push(l(`standalone: ${res.addedStandalone}`, `standalone: ${res.addedStandalone}`));
      }
      if (res.skipped > 0) parts.push(l(`пропущено: ${res.skipped}`, `skipped: ${res.skipped}`));
      const keepOpen = tab === 'files' && res.mafileResults.some((result) => !result.ok);
      if (keepOpen) {
        const importedFiles = new Set(files.filter((_, index) => res.mafileResults[index]?.ok).map((file) => file.id));
        setFiles((current) => current.filter((file) => !importedFiles.has(file.id)));
        setError(mafileImportErrors(res.mafileResults, res.errors));
      }
      onImported(`${l('Готово', 'Done')}: ${parts.join(', ')}`, res.entryIds[0], keepOpen);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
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
      <form className="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="guard-import-title" onSubmit={handleSubmit}>
        <div className="modal-header">
          <h2 id="guard-import-title" className="modal-title">
            {targetLabel
              ? l(`Прикрепить .maFile: ${targetLabel}`, `Attach .maFile: ${targetLabel}`)
              : l('Импорт Steam Guard (.maFile)', 'Import Steam Guard (.maFile)')}
          </h2>
          <button type="button" className="icon-btn" onClick={onClose} disabled={busy} aria-label={l('Закрыть', 'Close')}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-tabs cols-2" role="tablist">
          <span
            className="modal-tab-thumb"
            style={{ transform: `translateX(${tab === 'files' ? 0 : 100}%)` }}
            aria-hidden="true"
          />
          <button
            type="button"
            role="tab"
            disabled={busy}
            aria-selected={tab === 'files'}
            className={`modal-tab ${tab === 'files' ? 'active' : ''}`}
            onClick={() => {
              setTab('files');
              setError(null);
            }}
          >
            {l('Файлы .maFile', '.maFile files')}
          </button>
          <button
            type="button"
            role="tab"
            disabled={busy}
            aria-selected={tab === 'paste'}
            className={`modal-tab ${tab === 'paste' ? 'active' : ''}`}
            onClick={() => {
              setTab('paste');
              setError(null);
            }}
          >
            {l('Вставить текст / URI', 'Paste text / URI')}
          </button>
        </div>

        <div className="modal-body modal-body-scroll">
          {tab === 'files' ? (
            <>
              <div
                className={`guard-dropzone ${dragging ? 'is-dragging' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => void handleDrop(e)}
                onClick={() => void pickFiles()}
              >
                <Upload size={20} style={{ color: 'var(--text-secondary)' }} />
                <div className="guard-dropzone-title">
                  {targetId
                    ? l('Перетащите .maFile сюда или нажмите для выбора', 'Drop a .maFile here or click to browse')
                    : l('Перетащите один или несколько .maFile сюда', 'Drop one or more .maFile files here')}
                </div>
                <div className="guard-dropzone-sub">
                  {l(
                    'Файлы автоматически сопоставятся с аккаунтами по SteamID64 или логину.',
                    'Files automatically match saved accounts by SteamID64 or login.',
                  )}
                </div>
                <button
                  type="button"
                  className="btn btn-secondary guard-btn-sm"
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    void pickFiles();
                  }}
                >
                  <FolderOpen size={12.5} />
                  <span>{l('Выбрать файлы', 'Browse files')}</span>
                </button>
              </div>

              {files.length > 0 && (
                <div className="guard-import-list">
                  {files.map((f) => {
                    const match = matchLabelFor(f);
                    return (
                      <div key={f.id} className="guard-import-row">
                        <FileKey2
                          size={14}
                          style={{
                            color: f.preview.valid ? 'var(--ok)' : 'var(--danger)',
                            flexShrink: 0,
                          }}
                        />
                        <div className="guard-import-info">
                          <div className="guard-import-name">
                            <span>{f.preview.accountName || f.name}</span>
                            {f.preview.accountName && (
                              <span className="guard-import-file">{f.name}</span>
                            )}
                          </div>
                          <div className="guard-import-caps">
                            {f.preview.valid && (
                              <>
                                <span>TOTP</span>
                                {f.preview.hasConfirmations && (
                                  <span>{l('Подтверждения', 'Confirmations')}</span>
                                )}
                                {f.preview.hasRevocationCode && <span>{l('R-код', 'R-code')}</span>}
                                {f.preview.hasSessionToken && <span>{l('Сессия', 'Session')}</span>}
                              </>
                            )}
                          </div>
                        </div>
                        <span className={`guard-badge ${match.tone === 'ok' ? 'ok' : match.tone === 'warn' ? 'warn' : ''}`}>
                          {match.text}
                        </span>
                        <button
                          type="button"
                          className="icon-btn"
                          disabled={busy}
                          onClick={() => {
                            picker.remove(f.stagedId);
                            setFiles((prev) => prev.filter((x) => x.id !== f.id));
                          }}
                          aria-label={l('Убрать файл', 'Remove file')}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {!targetId && files.length > 0 && (
                <label className="guard-checkbox-row">
                  <input
                    type="checkbox"
                    checked={replaceExisting}
                    disabled={busy}
                    onChange={(e) => setReplaceExisting(e.target.checked)}
                  />
                  <span>
                    {l(
                      'Заменять уже привязанный maFile при совпадении аккаунта',
                      'Replace existing linked maFile when an account matches',
                    )}
                  </span>
                </label>
              )}
            </>
          ) : (
            <>
              <div className="field">
                <label className="field-label" htmlFor="guard-paste-input">
                  <span>{l('maFile JSON, otpauth:// или shared_secret', 'maFile JSON, otpauth://, or shared_secret')}</span>
                </label>
                <textarea
                  id="guard-paste-input"
                  className="textarea"
                  style={{ minHeight: 120 }}
                  value={pasteText}
                  disabled={busy}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder={'{"shared_secret": "...", "identity_secret": "...", "revocation_code": "R12345", ...}'}
                  autoFocus
                  spellCheck={false}
                />
                {pastePreview?.valid && (
                  <div className="guard-cap-strip">
                    <span className="guard-cap-chip ok">
                      <Check size={11} />
                      <span>TOTP</span>
                    </span>
                    {pastePreview.hasConfirmations && (
                      <span className="guard-cap-chip ok">
                        <Check size={11} />
                        <span>{l('Подтверждения', 'Confirmations')}</span>
                      </span>
                    )}
                    {pastePreview.hasRevocationCode && (
                      <span className="guard-cap-chip">
                        <Check size={11} />
                        <span>{l('R-код', 'R-code')}</span>
                      </span>
                    )}
                    {pastePreview.accountName && (
                      <span className="guard-cap-chip">{pastePreview.accountName}</span>
                    )}
                    {pastePreview.steamId && (
                      <span className="guard-cap-chip mono">{pastePreview.steamId}</span>
                    )}
                  </div>
                )}
                {pastePreview?.sessionTokenMismatch && (
                  <span className="guard-picker-warn" role="status">
                    {l(
                      'Токен сессии из .maFile принадлежит другому аккаунту Steam. Выберите подходящий файл или удалите из него этот токен.',
                      'The session token in this .maFile belongs to a different Steam account. Choose a matching file or remove the token from it.',
                    )}
                  </span>
                )}
              </div>

              {!targetId && (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <div className="field">
                    <label className="field-label" htmlFor="guard-paste-target">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Link2 size={11.5} />
                        {l('Привязать к аккаунту', 'Link to account')}
                      </span>
                    </label>
                    <select
                      id="guard-paste-target"
                      className="input guard-select"
                      value={pasteTargetId}
                      disabled={busy}
                      onChange={(e) => setPasteTargetId(e.target.value)}
                    >
                      <option value="">{l('Авто / standalone', 'Auto / standalone')}</option>
                      {accounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.label} ({a.login}){a.hasGuard ? ' • Guard' : ''}
                        </option>
                      ))}
                      {pcAccounts
                        .filter((pc) => !pc.vaultAccountId)
                        .map((pc) => (
                          <option key={`pc:${pc.steamId}`} value={`pc:${pc.steamId}`}>
                            {pc.personaName || pc.login} ({pc.login}) · {l('На ПК', 'On PC')}
                          </option>
                        ))}
                    </select>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="guard-paste-name">
                      <span>{l('Название (для standalone)', 'Label (if standalone)')}</span>
                    </label>
                    <input
                      id="guard-paste-name"
                      className="input"
                      value={pasteName}
                      onChange={(e) => setPasteName(e.target.value)}
                      placeholder={pastePreview?.accountName || l('например, smurf_01', 'e.g. smurf_01')}
                      disabled={busy || Boolean(pasteTargetId)}
                    />
                  </div>
                </div>
              )}
            </>
          )}

          {error && <div className="form-error">{error}</div>}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            {l('Отмена', 'Cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy && <Loader2 size={13} className="spin" />}
            <span>
              {targetId
                ? l('Прикрепить', 'Attach')
                : l('Импортировать', 'Import')}
            </span>
          </button>
        </div>
      </form>
    </div>
  );
};
