import type { GuardEntryView, GuardFetchError, TwoFactorStatusView } from '@shared/types';
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderDown,
  Link2Off,
  Loader2,
  Pencil,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Unlink,
  Upload,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { formatDateTime } from './guardAvatar';

interface GuardKeysPaneProps {
  entry: GuardEntryView;
  status: TwoFactorStatusView | null;
  statusLoading: boolean;
  statusError: GuardFetchError | null;
  totalGuardCount: number;
  onCheckStatus: () => void;
  onConnectSession: () => void;
  onDisconnectSession: () => void;
  onReplaceMafile: () => void;
  onUnlinkLocal: () => void;
  onOpenTransfer: () => void;
  onOpenRemoveSteam: () => void;
  onRenamedStandalone: (label: string, note: string) => Promise<void>;
  onToast: (kind: 'ok' | 'err', text: string) => void;
}

const describeScheme = (scheme: number, l: (ru: string, en: string) => string): string => {
  switch (scheme) {
    case 0:
      return l('Отключён', 'Disabled');
    case 1:
      return l('Email Guard', 'Email Guard');
    case 2:
      return l('Мобильный аутентификатор (2FA)', 'Mobile Authenticator (2FA)');
    default:
      return `#${scheme}`;
  }
};

export const GuardKeysPane = ({
  entry,
  status,
  statusLoading,
  statusError,
  totalGuardCount,
  onCheckStatus,
  onConnectSession,
  onDisconnectSession,
  onReplaceMafile,
  onUnlinkLocal,
  onOpenTransfer,
  onOpenRemoveSteam,
  onRenamedStandalone,
  onToast,
}: GuardKeysPaneProps) => {
  const { lang, l } = useI18n();
  const [rcode, setRcode] = useState<string | null>(null);
  const [rcodeVisible, setRcodeVisible] = useState(false);
  const [uri, setUri] = useState<string | null>(null);
  const [uriVisible, setUriVisible] = useState(false);
  const [includeSessionExport, setIncludeSessionExport] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [editingMeta, setEditingMeta] = useState(false);
  const [metaLabel, setMetaLabel] = useState(entry.label);
  const [metaNote, setMetaNote] = useState(entry.note);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const entryIdRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    entryIdRef.current = entry.id;
    return () => { entryIdRef.current = null; };
  }, [entry.id]);

  useEffect(() => {
    setRcode(null);
    setRcodeVisible(false);
    setUri(null);
    setUriVisible(false);
    setConfirmUnlink(false);
    setEditingMeta(false);
    setMetaLabel(entry.label);
    setMetaNote(entry.note);
  }, [entry.id, entry.label, entry.note]);

  const copyValue = async (key: string, val: string, label: string) => {
    if (entryIdRef.current !== entry.id) return;
    try {
      await window.steamDock.copyText(val, 30_000);
      if (entryIdRef.current !== entry.id) return;
      setCopiedField(key);
      setTimeout(() => setCopiedField((c) => (c === key ? null : c)), 1300);
      onToast('ok', l(`${label} скопирован`, `Copied ${label}`));
    } catch (err) {
      if (entryIdRef.current === entry.id) onToast('err', err instanceof Error ? err.message : String(err));
    }
  };

  const readSecret = async (field: 'revocationCode' | 'uri') => {
    try {
      const secret = await window.steamDock.guard.revealSecret(entry.id, field);
      if (entryIdRef.current !== entry.id) return null;
      if (!secret) {
        onToast('err', l('Секрет отсутствует в maFile', 'Secret not found in maFile'));
      }
      return secret;
    } catch (err) {
      if (entryIdRef.current === entry.id) onToast('err', err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const revealRcode = async () => {
    if (rcodeVisible) {
      setRcodeVisible(false);
      return;
    }
    const secret = rcode ?? await readSecret('revocationCode');
    if (!secret || entryIdRef.current !== entry.id) return;
    setRcode(secret);
    setRcodeVisible(true);
  };

  const copyRcode = async () => {
    const secret = rcode ?? await readSecret('revocationCode');
    if (!secret || entryIdRef.current !== entry.id) return;
    await copyValue('rcode', secret, l('R-код', 'R-code'));
  };

  const revealUri = async () => {
    if (uriVisible) {
      setUriVisible(false);
      return;
    }
    const secret = uri ?? await readSecret('uri');
    if (!secret || entryIdRef.current !== entry.id) return;
    setUri(secret);
    setUriVisible(true);
  };

  const handleExportOne = async () => {
    setExporting(true);
    try {
      const res = await window.steamDock.guard.exportOne(entry.id, includeSessionExport);
      if (res.canceled) return;
      if (res.ok) {
        onToast('ok', l('Файл .maFile сохранён', '.maFile exported'));
      } else {
        onToast('err', res.error ?? l('Ошибка экспорта', 'Export failed'));
      }
    } finally {
      setExporting(false);
    }
  };

  const handleExportAll = async () => {
    setExporting(true);
    try {
      const res = await window.steamDock.guard.exportAll(includeSessionExport);
      if (res.canceled) return;
      if (res.ok) {
        onToast(
          'ok',
          l(`Экспортировано файлов: ${res.count}`, `Exported ${res.count} .maFile files`),
        );
      } else {
        onToast('err', res.error ?? l('Ошибка экспорта', 'Export failed'));
      }
    } finally {
      setExporting(false);
    }
  };

  const saveMeta = async () => {
    await onRenamedStandalone(metaLabel, metaNote);
    setEditingMeta(false);
  };

  return (
    <div className="guard-pane guard-keys-pane">
      {/* Recovery R-code block */}
      <div className="guard-info-card">
        <div className="guard-info-card-head">
          <div>
            <div className="guard-info-title">{l('Код восстановления (R-код)', 'Revocation code (R-code)')}</div>
            <div className="guard-info-desc">
              {l(
                'Нужен для отключения аутентификатора при потере доступа. Храните копию отдельно.',
                'Used to remove the authenticator if you lose access. Keep a separate backup.',
              )}
            </div>
          </div>
          {entry.capabilities.hasRevocationCode ? (
            <div className="guard-rcode-box">
              <span className="guard-rcode-val mono">
                {rcodeVisible && rcode ? rcode : 'R•••••'}
              </span>
              <button
                type="button"
                className="icon-btn"
                onClick={() => void revealRcode()}
                aria-label={rcodeVisible ? l('Скрыть R-код', 'Hide R-code') : l('Показать R-код', 'Reveal R-code')}
              >
                {rcodeVisible ? <EyeOff size={13.5} /> : <Eye size={13.5} />}
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => void copyRcode()}
                aria-label={l('Скопировать R-код', 'Copy R-code')}
              >
                {copiedField === 'rcode' ? (
                  <Check size={13.5} style={{ color: 'var(--ok)' }} />
                ) : (
                  <Copy size={13.5} />
                )}
              </button>
            </div>
          ) : (
            <span className="guard-badge">{l('Нет в файле', 'Not stored')}</span>
          )}
        </div>
      </div>

      {/* Standalone metadata edit */}
      {entry.source === 'standalone' && (
        <div className="guard-info-card">
          <div className="guard-info-card-head">
            <div>
              <div className="guard-info-title">{l('Название и заметка', 'Label and note')}</div>
              <div className="guard-info-desc">
                {entry.note ||
                  (entry.onPc
                    ? l(
                        'Связано с аккаунтом Steam на этом ПК (local.vdf)',
                        'Linked with Steam account on this PC (local.vdf)',
                      )
                    : l(
                        'Standalone-запись (видна только в разделе Guard)',
                        'Standalone entry (visible only in Guard)',
                      ))}
              </div>
            </div>
            {!editingMeta && (
              <button
                type="button"
                className="btn btn-secondary guard-btn-sm"
                onClick={() => setEditingMeta(true)}
              >
                <Pencil size={12} />
                <span>{l('Изменить', 'Edit')}</span>
              </button>
            )}
          </div>
          {editingMeta && (
            <div className="guard-meta-edit">
              <input
                className="input"
                value={metaLabel}
                onChange={(e) => setMetaLabel(e.target.value)}
                placeholder={l('Название', 'Label')}
                maxLength={64}
              />
              <input
                className="input"
                value={metaNote}
                onChange={(e) => setMetaNote(e.target.value)}
                placeholder={l('Заметка', 'Note')}
                maxLength={64}
              />
              <button type="button" className="btn btn-ghost guard-btn-sm" onClick={() => setEditingMeta(false)}>
                {l('Отмена', 'Cancel')}
              </button>
              <button type="button" className="btn btn-primary guard-btn-sm" onClick={() => void saveMeta()}>
                {l('Сохранить', 'Save')}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Session & technical fields */}
      <div className="guard-info-card">
        <div className="guard-info-card-head">
          <div className="guard-info-title">{l('Данные аутентификатора', 'Authenticator details')}</div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="btn btn-secondary guard-btn-sm" onClick={onConnectSession}>
              <Smartphone size={12} />
              <span>
                {entry.capabilities.hasMobileSession
                  ? l('Обновить сессию', 'Update session')
                  : l('Подключить MobileApp', 'Connect MobileApp')}
              </span>
            </button>
            {entry.capabilities.hasCachedMobileSession && (
              <button
                type="button"
                className="icon-btn"
                onClick={onDisconnectSession}
                title={l('Очистить кэш мобильной сессии', 'Clear cached mobile session')}
                aria-label={l('Очистить кэш мобильной сессии', 'Clear cached mobile session')}
              >
                <Link2Off size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="guard-kv-list">
          <div className="guard-kv-row">
            <span className="guard-kv-label">SteamID64</span>
            <span className="guard-kv-val mono">{entry.steamId ?? '—'}</span>
          </div>
          <div className="guard-kv-row">
            <span className="guard-kv-label">Device ID</span>
            <span className="guard-kv-val mono">{entry.deviceId ?? l('авто (из SteamID)', 'auto (from SteamID)')}</span>
          </div>
          {entry.tokenGid && (
            <div className="guard-kv-row">
              <span className="guard-kv-label">Token GID</span>
              <span className="guard-kv-val mono">{entry.tokenGid}</span>
            </div>
          )}
          {entry.serialNumber && (
            <div className="guard-kv-row">
              <span className="guard-kv-label">Serial Number</span>
              <span className="guard-kv-val mono">{entry.serialNumber}</span>
            </div>
          )}
          <div className="guard-kv-row">
            <span className="guard-kv-label">{l('Сессия', 'Session')}</span>
            <span className="guard-kv-val">
              {entry.capabilities.hasMobileSession
                ? l('MobileApp (полный доступ: трейды, push, QR)', 'MobileApp (full: trades, push, QR)')
                : entry.source === 'standalone' && entry.hasPcSession
                  ? l(
                      'Сессия Steam на ПК (local.vdf — трейды и маркет)',
                      'Local Steam PC session (local.vdf — trades & market)',
                    )
                  : entry.capabilities.hasWebSession
                    ? l('Веб / SteamClient (трейды и маркет)', 'Web / SteamClient (trades & market)')
                    : l('Не подключена (только TOTP)', 'Not connected (TOTP only)')}
            </span>
          </div>
          <div className="guard-kv-row">
            <span className="guard-kv-label">{l('Добавлен', 'Added')}</span>
            <span className="guard-kv-val">{formatDateTime(entry.addedAt, lang)}</span>
          </div>
        </div>

        {entry.hasUri && (
          <div className="guard-uri-row">
            <button type="button" className="btn-ghost guard-picker-link" onClick={() => void revealUri()}>
              {uriVisible ? <EyeOff size={11.5} /> : <Eye size={11.5} />}
              <span>{uriVisible ? l('Скрыть otpauth URI', 'Hide otpauth URI') : l('Показать otpauth URI', 'Show otpauth URI')}</span>
            </button>
            {uriVisible && uri && (
              <div className="guard-uri-box">
                <code className="mono">{uri}</code>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => void copyValue('uri', uri, 'otpauth URI')}
                  aria-label={l('Скопировать otpauth URI', 'Copy otpauth URI')}
                >
                  <Copy size={12.5} />
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Server QueryStatus */}
      <div className="guard-info-card">
        <div className="guard-info-card-head">
          <div className="guard-info-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <ShieldCheck size={14} style={{ color: 'var(--text-secondary)' }} />
            <span>{l('Статус на сервере Steam', 'Steam server status')}</span>
          </div>
          <button
            type="button"
            className="btn btn-secondary guard-btn-sm"
            onClick={onCheckStatus}
            disabled={statusLoading}
          >
            {statusLoading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
            <span>{l('Проверить', 'Check')}</span>
          </button>
        </div>

        {statusError && (
          <div className="guard-status-err">{statusError.message}</div>
        )}

        {status ? (
          <div className="guard-kv-list">
            <div className="guard-kv-row">
              <span className="guard-kv-label">{l('Схема защиты', 'Guard scheme')}</span>
              <span className="guard-kv-val">{describeScheme(status.steamguardScheme, l)}</span>
            </div>
            <div className="guard-kv-row">
              <span className="guard-kv-label">{l('Создан в Steam', 'Created on Steam')}</span>
              <span className="guard-kv-val">{formatDateTime(status.timeCreated, lang)}</span>
            </div>
            {status.timeTransferred && (
              <div className="guard-kv-row">
                <span className="guard-kv-label">{l('Перенесён', 'Transferred')}</span>
                <span className="guard-kv-val">{formatDateTime(status.timeTransferred, lang)}</span>
              </div>
            )}
            {status.revocationAttemptsRemaining !== null && (
              <div className="guard-kv-row">
                <span className="guard-kv-label">{l('Попыток R-кода осталось', 'R-code attempts left')}</span>
                <span className="guard-kv-val mono">{status.revocationAttemptsRemaining}</span>
              </div>
            )}
            {status.classifiedAgent && (
              <div className="guard-kv-row">
                <span className="guard-kv-label">{l('Клиент активации', 'Agent')}</span>
                <span className="guard-kv-val mono">{status.classifiedAgent}</span>
              </div>
            )}
          </div>
        ) : (
          !statusError && (
            <div className="guard-info-desc">
              {l(
                'Запросите ITwoFactorService/QueryStatus, чтобы проверить актуальное состояние 2FA на серверах Valve.',
                'Query ITwoFactorService/QueryStatus to inspect live 2FA status on Valve servers.',
              )}
            </div>
          )
        )}
      </div>

      {/* Export / Backup */}
      <div className="guard-info-card">
        <div className="guard-info-card-head">
          <div>
            <div className="guard-info-title">{l('Резервная копия .maFile', 'Backup & .maFile')}</div>
            <div className="guard-info-desc">
              {l(
                'Совместимо с SDA, ArchiSteamFarm и steamguard-cli.',
                'Compatible with SDA, ArchiSteamFarm, and steamguard-cli.',
              )}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary guard-btn-sm" onClick={onReplaceMafile}>
              <Upload size={12} />
              <span>{l('Заменить', 'Replace')}</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary guard-btn-sm"
              disabled={exporting}
              onClick={() => void handleExportOne()}
            >
              <Download size={12} />
              <span>{l('Экспорт .maFile', 'Export .maFile')}</span>
            </button>
            {totalGuardCount > 1 && (
              <button
                type="button"
                className="btn btn-ghost guard-btn-sm"
                disabled={exporting}
                onClick={() => void handleExportAll()}
              >
                <FolderDown size={12} />
                <span>{l('Все', 'Export all')}</span>
              </button>
            )}
          </div>
        </div>
        <label className="guard-checkbox-row">
          <input
            type="checkbox"
            checked={includeSessionExport}
            onChange={(e) => setIncludeSessionExport(e.target.checked)}
          />
          <span>
            {l(
              'Включить сохранённый Refresh Token сессии в экспортируемый файл (не рекомендуется для облачных копий)',
              'Include cached session Refresh Token in exported file (not recommended for cloud backups)',
            )}
          </span>
        </label>
      </div>

      {/* Danger Zone */}
      <div className="guard-danger-card">
        <div className="guard-danger-title">
          <ShieldAlert size={14} />
          <span>{l('Управление и опасная зона', 'Lifecycle & danger zone')}</span>
        </div>

        <div className="guard-danger-row">
          <div>
            <div className="guard-danger-name">{l('Отвязать локально', 'Unlink locally')}</div>
            <div className="guard-info-desc">
              {l(
                'Удалит .maFile только из SteamDock. Защита Steam Guard на аккаунте останется включённой.',
                'Removes .maFile from SteamDock only. Steam Guard stays active on your Steam account.',
              )}
            </div>
          </div>
          {confirmUnlink ? (
            <div className="guard-inline-confirm">
              <button
                type="button"
                className="btn btn-ghost guard-btn-sm"
                onClick={() => setConfirmUnlink(false)}
              >
                {l('Отмена', 'Cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger guard-btn-sm"
                onClick={() => {
                  setConfirmUnlink(false);
                  onUnlinkLocal();
                }}
              >
                {l('Удалить из базы', 'Remove local')}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-secondary guard-btn-sm"
              onClick={() => setConfirmUnlink(true)}
            >
              <Unlink size={12} />
              <span>{l('Отвязать', 'Unlink')}</span>
            </button>
          )}
        </div>

        <div className="guard-danger-row">
          <div>
            <div className="guard-danger-name">
              {l('Перенести / перевыпустить по SMS', 'Transfer / reissue via SMS')}
            </div>
            <div className="guard-info-desc">
              {l(
                'Запросит SMS-код и выпустит новый shared_secret и R-код (старое устройство перестанет работать).',
                'Sends an SMS challenge and issues a new shared_secret and R-code (old device is deactivated).',
              )}
            </div>
          </div>
          <button type="button" className="btn btn-secondary guard-btn-sm" onClick={onOpenTransfer}>
            {l('Перевыпустить', 'Reissue')}
          </button>
        </div>

        <div className="guard-danger-row">
          <div>
            <div className="guard-danger-name">
              {l('Отключить Guard в Steam', 'Remove Guard from Steam')}
            </div>
            <div className="guard-info-desc">
              {l(
                'Реально снимет мобильный 2FA на серверах Steam (по R-коду или SMS). Включит 15-дневный холд трейдов и маркета.',
                'Disables mobile 2FA on Valve servers (via R-code or SMS). Triggers a 15-day trade & market hold.',
              )}
            </div>
          </div>
          <button type="button" className="btn btn-danger guard-btn-sm" onClick={onOpenRemoveSteam}>
            {l('Отключить в Steam', 'Remove from Steam')}
          </button>
        </div>
      </div>
    </div>
  );
};
