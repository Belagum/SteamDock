import type { GuardCapabilities, GuardPreviewInfo, PickedMafileItem } from '@shared/types';
import { AlertTriangle, Check, FileKey2, FolderOpen, X } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '../i18n';

interface MafilePickerFieldProps {
  value: string;
  stagedId?: string;
  fileName: string | null;
  preview: GuardPreviewInfo | null;
  pickFile: () => ReturnType<Window['steamDock']['guard']['pickFiles']>;
  onReadingChange: (reading: boolean) => void;
  onChange: (next: string | PickedMafileItem, fileName: string | null) => void;
  existingCapabilities?: GuardCapabilities | null;
  clearExisting?: boolean;
  onClearExisting?: (clear: boolean) => void;
  expectedLogin?: string;
  expectedSteamId?: string | null;
  disabled?: boolean;
  compact?: boolean;
  id?: string;
}

const MAX_DROP_BYTES = 512 * 1024;

export const MafilePickerField = ({
  value,
  stagedId,
  fileName,
  preview,
  pickFile,
  onReadingChange,
  onChange,
  existingCapabilities = null,
  clearExisting = false,
  onClearExisting,
  expectedLogin,
  expectedSteamId,
  disabled = false,
  compact = false,
  id = 'acc-guard',
}: MafilePickerFieldProps) => {
  const { l } = useI18n();
  const [dragging, setDragging] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);

  const handlePick = async () => {
    if (disabled) return;
    setDropError(null);
    onReadingChange(true);
    try {
      const res = await pickFile();
      if (res.canceled) return;
      if (res.errors.length > 0 && res.files.length === 0) {
        setDropError(res.errors[0]!);
        return;
      }
      const first = res.files[0];
      if (!first) return;
      onClearExisting?.(false);
      onChange(first, first.name);
    } catch (err) {
      setDropError(err instanceof Error ? err.message : String(err));
    } finally {
      onReadingChange(false);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    setDropError(null);
    const file = e.dataTransfer.files?.[0];
    if (!file || disabled) return;
    if (file.size > MAX_DROP_BYTES) {
      setDropError(l('Файл слишком большой (> 512 КБ)', 'File is too large (> 512 KB)'));
      return;
    }
    onReadingChange(true);
    try {
      const content = await file.text();
      onClearExisting?.(false);
      onChange(content, file.name);
    } catch {
      setDropError(l('Не удалось прочитать файл', 'Could not read file'));
    } finally {
      onReadingChange(false);
    }
  };

  const cleanExpectedLogin = (expectedLogin ?? '').trim().toLowerCase();
  const steamIdMismatch =
    Boolean(preview?.valid && preview.steamId && expectedSteamId && preview.steamId !== expectedSteamId);
  const loginMismatch =
    Boolean(
      !steamIdMismatch &&
        preview?.valid &&
        preview.accountName &&
        cleanExpectedLogin &&
        preview.accountName.toLowerCase() !== cleanExpectedLogin,
    );

  const hasInput = Boolean(fileName !== null || stagedId || value.trim());
  const hasExisting = Boolean(existingCapabilities && !clearExisting && !hasInput);

  return (
    <div className="field">
      <div className="field-label">
        <label htmlFor={id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span>{l('Steam Guard / .maFile (необязательно)', 'Steam Guard / .maFile (optional)')}</span>
        </label>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {hasInput && (
            <button
              type="button"
              className="btn-ghost guard-picker-link"
              disabled={disabled}
              onClick={() => {
                setDropError(null);
                onChange('', null);
              }}
            >
              <X size={11.5} />
              <span>{l('Очистить', 'Clear')}</span>
            </button>
          )}
          {hasExisting && onClearExisting && (
            <button
              type="button"
              className="btn-ghost guard-picker-link danger"
              onClick={() => onClearExisting(true)} disabled={disabled}
            >
              {l('Отвязать Guard', 'Unlink Guard')}
            </button>
          )}
          {clearExisting && existingCapabilities && onClearExisting && (
            <button
              type="button"
              className="btn-ghost guard-picker-link"
              onClick={() => onClearExisting(false)} disabled={disabled}
            >
              {l('Вернуть Guard', 'Keep Guard')}
            </button>
          )}
          <button type="button" className="btn-ghost guard-picker-link" onClick={() => void handlePick()} disabled={disabled}>
            <FolderOpen size={11.5} />
            <span>{l('Выбрать файл', 'Choose file')}</span>
          </button>
        </div>
      </div>

      <div
        className={`guard-picker-zone ${dragging ? 'is-dragging' : ''} ${
          preview?.valid ? 'is-valid' : preview && !preview.valid ? 'is-invalid' : ''
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => void handleDrop(e)}
      >
        {fileName !== null ? (
          <div className="guard-picker-file" id={id}>
            <FileKey2 size={14} style={{ color: preview?.valid ? 'var(--ok)' : 'var(--text-muted)', flexShrink: 0 }} />
            <span className="guard-picker-filename">{fileName}</span>
            {preview?.accountName && (
              <span className="guard-picker-meta" title={preview.accountName}>{preview.accountName}</span>
            )}
          </div>
        ) : (
          <textarea
            id={id}
            className="textarea guard-picker-textarea"
            style={{ minHeight: compact ? 52 : 64 }}
            value={value}
            disabled={disabled}
            onChange={(e) => {
              setDropError(null);
              if (e.target.value) onClearExisting?.(false);
              onChange(e.target.value, null);
            }}
            placeholder={
              clearExisting && existingCapabilities
                ? l(
                    'Steam Guard будет отвязан локально при сохранении.',
                    'Steam Guard will be unlinked locally on save.',
                  )
                : hasExisting
                  ? l(
                      'Guard уже привязан. Перетащите или вставьте новый .maFile для замены.',
                      'Guard is linked. Drop or paste a new .maFile to replace it.',
                    )
                  : l(
                      'Вставьте .maFile (JSON), otpauth://, shared_secret или перетащите файл сюда',
                      'Paste .maFile (JSON), otpauth://, shared_secret, or drop a file here',
                    )
            }
            spellCheck={false}
          />
        )}
      </div>

      {hasExisting && existingCapabilities && (
        <div className="guard-cap-strip">
          <span className="guard-cap-chip ok">
            <Check size={11} />
            <span>TOTP</span>
          </span>
          {existingCapabilities.hasConfirmations && (
            <span className="guard-cap-chip ok">
              <Check size={11} />
              <span>{l('Подтверждения', 'Confirmations')}</span>
            </span>
          )}
          {existingCapabilities.hasRevocationCode && (
            <span className="guard-cap-chip">
              <Check size={11} />
              <span>{l('R-код', 'R-code')}</span>
            </span>
          )}
          {existingCapabilities.hasMobileSession && (
            <span className="guard-cap-chip indigo">
              <Check size={11} />
              <span>{l('Мобильная сессия', 'Mobile session')}</span>
            </span>
          )}
        </div>
      )}

      {preview && preview.valid && (
        <div className="guard-cap-strip">
          <span className="guard-cap-chip ok">
            <Check size={11} />
            <span>TOTP</span>
          </span>
          {preview.hasConfirmations && (
            <span className="guard-cap-chip ok">
              <Check size={11} />
              <span>{l('Подтверждения', 'Confirmations')}</span>
            </span>
          )}
          {preview.hasRevocationCode && (
            <span className="guard-cap-chip">
              <Check size={11} />
              <span>{l('R-код', 'R-code')}</span>
            </span>
          )}
          {preview.hasSessionToken && (
            <span className="guard-cap-chip indigo">
              <Check size={11} />
              <span>
                {preview.sessionTokenPlatform === 'mobile'
                  ? l('Мобильная сессия', 'Mobile session')
                  : l('Сессия в файле', 'Embedded session')}
              </span>
            </span>
          )}
          {preview.steamId && (
            <span className="guard-cap-chip mono">{preview.steamId}</span>
          )}
        </div>
      )}

      {preview && !preview.valid && hasInput && (
        <span className="guard-picker-warn danger">
          {l(
            'Не удалось распознать maFile JSON, otpauth:// или shared_secret',
            'Could not parse maFile JSON, otpauth://, or shared_secret',
          )}
        </span>
      )}

      {preview?.sessionTokenMismatch && (
        <span className="guard-picker-warn" role="status">
          <AlertTriangle size={12} />
          <span>{l(
            'Токен сессии из .maFile принадлежит другому аккаунту Steam. Выберите подходящий файл или удалите из него этот токен.',
            'The session token in this .maFile belongs to a different Steam account. Choose a matching file or remove the token from it.',
          )}</span>
        </span>
      )}

      {dropError && <span className="guard-picker-warn danger">{dropError}</span>}

      {steamIdMismatch && preview?.steamId && (
        <span className="guard-picker-warn">
          <AlertTriangle size={12} />
          <span>
            {l(
              `SteamID в maFile (${preview.steamId}) отличается от токена (${expectedSteamId})`,
              `maFile SteamID (${preview.steamId}) does not match token (${expectedSteamId})`,
            )}
          </span>
        </span>
      )}

      {loginMismatch && preview?.accountName && (
        <span className="guard-picker-warn">
          <AlertTriangle size={12} />
          <span>
            {l(
              `В maFile указан логин «${preview.accountName}» — проверьте, что файл от нужного аккаунта`,
              `maFile specifies login "${preview.accountName}" — check it matches this account`,
            )}
          </span>
        </span>
      )}
    </div>
  );
};
