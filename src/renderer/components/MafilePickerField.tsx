import type { GuardCapabilities, GuardPreviewInfo } from '@shared/types';
import { AlertTriangle, Check, FileKey2, FolderOpen, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';

interface MafilePickerFieldProps {
  value: string;
  onChange: (next: string, fileName?: string | null) => void;
  existingCapabilities?: GuardCapabilities | null;
  clearExisting?: boolean;
  onClearExisting?: (clear: boolean) => void;
  expectedLogin?: string;
  expectedSteamId?: string | null;
  onDetectedAccountName?: (name: string) => void;
  compact?: boolean;
  id?: string;
}

const MAX_DROP_BYTES = 512 * 1024;

export const MafilePickerField = ({
  value,
  onChange,
  existingCapabilities = null,
  clearExisting = false,
  onClearExisting,
  expectedLogin,
  expectedSteamId,
  onDetectedAccountName,
  compact = false,
  id = 'acc-guard',
}: MafilePickerFieldProps) => {
  const { l } = useI18n();
  const [preview, setPreview] = useState<GuardPreviewInfo | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);

  useEffect(() => {
    const trimmed = value.trim();
    if (!trimmed) {
      setPreview(null);
      setFileName(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      void window.steamDock.guard.preview(trimmed).then((info) => {
        if (!alive) return;
        setPreview(info);
        if (info.valid && info.accountName && onDetectedAccountName) {
          onDetectedAccountName(info.accountName);
        }
      });
    }, 90);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [value, onDetectedAccountName]);

  const pickFile = async () => {
    setDropError(null);
    const res = await window.steamDock.guard.pickFiles({ multi: false });
    if (res.canceled) return;
    if (res.errors.length > 0 && res.files.length === 0) {
      setDropError(res.errors[0]!);
      return;
    }
    const first = res.files[0];
    if (!first) return;
    setFileName(first.name);
    setPreview(first.preview);
    onClearExisting?.(false);
    onChange(first.content, first.name);
    if (first.preview.valid && first.preview.accountName && onDetectedAccountName) {
      onDetectedAccountName(first.preview.accountName);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    setDropError(null);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    if (file.size > MAX_DROP_BYTES) {
      setDropError(l('Файл слишком большой (> 512 КБ)', 'File is too large (> 512 KB)'));
      return;
    }
    try {
      const content = await file.text();
      setFileName(file.name);
      onClearExisting?.(false);
      onChange(content, file.name);
    } catch {
      setDropError(l('Не удалось прочитать файл', 'Could not read file'));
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

  const hasExisting = Boolean(existingCapabilities && !clearExisting && !value.trim());

  return (
    <div className="field">
      <div className="field-label">
        <label htmlFor={id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span>{l('Steam Guard / .maFile (необязательно)', 'Steam Guard / .maFile (optional)')}</span>
        </label>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {value.trim() && (
            <button
              type="button"
              className="btn-ghost guard-picker-link"
              onClick={() => {
                setFileName(null);
                setPreview(null);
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
              onClick={() => onClearExisting(true)}
            >
              {l('Отвязать Guard', 'Unlink Guard')}
            </button>
          )}
          {clearExisting && existingCapabilities && onClearExisting && (
            <button
              type="button"
              className="btn-ghost guard-picker-link"
              onClick={() => onClearExisting(false)}
            >
              {l('Вернуть Guard', 'Keep Guard')}
            </button>
          )}
          <button type="button" className="btn-ghost guard-picker-link" onClick={() => void pickFile()}>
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
        {fileName && preview?.valid ? (
          <div className="guard-picker-file">
            <FileKey2 size={14} style={{ color: 'var(--ok)', flexShrink: 0 }} />
            <span className="guard-picker-filename">{fileName}</span>
            {preview.accountName && (
              <span className="guard-picker-meta">{preview.accountName}</span>
            )}
          </div>
        ) : (
          <textarea
            id={id}
            className="textarea guard-picker-textarea"
            style={{ minHeight: compact ? 52 : 64 }}
            value={value}
            onChange={(e) => {
              setFileName(null);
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

      {preview && !preview.valid && value.trim() && (
        <span className="guard-picker-warn danger">
          {l(
            'Не удалось распознать maFile JSON, otpauth:// или shared_secret',
            'Could not parse maFile JSON, otpauth://, or shared_secret',
          )}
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
