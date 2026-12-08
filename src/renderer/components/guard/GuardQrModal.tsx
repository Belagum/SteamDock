import type { GuardEntryView, PendingLoginApprovalView } from '@shared/types';
import {
  AlertTriangle,
  Check,
  ClipboardPaste,
  Globe,
  ImageUp,
  Loader2,
  MapPin,
  Monitor,
  QrCode,
  Smartphone,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { decodeQrFromImageBlob, extractSteamQrUrl } from './qrDecode';

interface GuardQrModalProps {
  entry: GuardEntryView;
  onClose: () => void;
  onApproved: (approved: boolean) => void;
  onNeedMobileSession: () => void;
}

export const GuardQrModal = ({
  entry,
  onClose,
  onApproved,
  onNeedMobileSession,
}: GuardQrModalProps) => {
  const { l } = useI18n();
  const [qrUrl, setQrUrl] = useState('');
  const [decoding, setDecoding] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [session, setSession] = useState<PendingLoginApprovalView | null>(null);
  const [persist, setPersist] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsMobile, setNeedsMobile] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const inspectUrl = useCallback(
    async (raw: string) => {
      const extracted = extractSteamQrUrl(raw);
      if (!extracted) {
        setError(
          l(
            'Не найдена ссылка QR Steam (формат https://s.team/q/...)',
            'No Steam QR link found (expected https://s.team/q/...)',
          ),
        );
        return;
      }
      setQrUrl(extracted);
      setError(null);
      setNeedsMobile(false);
      setInspecting(true);
      try {
        const res = await window.steamDock.guard.inspectQr(entry.id, extracted);
        if (res.ok) {
          setSession(res.session);
          setPersist(res.session.requestedPersistence === 'persistent');
        } else {
          setSession(null);
          setError(res.error);
          if (res.errorCode === 'NEEDS_MOBILE_SESSION' || res.errorCode === 'NO_SESSION') {
            setNeedsMobile(true);
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setInspecting(false);
      }
    },
    [entry.id, l],
  );

  const handleImageBlob = useCallback(
    async (blob: Blob) => {
      setError(null);
      setDecoding(true);
      try {
        const decoded = await decodeQrFromImageBlob(blob);
        if (!decoded) {
          setError(
            l(
              'QR-код на изображении не распознан. Попробуйте более чёткий скриншот области с QR.',
              'Could not decode a QR code from this image. Try cropping closer to the QR code.',
            ),
          );
          return;
        }
        if (!decoded.steamUrl) {
          setError(
            l(
              `Распознан QR, но это не ссылка входа Steam: ${decoded.raw.slice(0, 60)}`,
              `Decoded QR is not a Steam sign-in URL: ${decoded.raw.slice(0, 60)}`,
            ),
          );
          return;
        }
        await inspectUrl(decoded.steamUrl);
      } catch {
        setError(l('Не удалось обработать изображение', 'Could not decode image file'));
      } finally {
        setDecoding(false);
      }
    },
    [inspectUrl, l],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            void handleImageBlob(blob);
            return;
          }
        }
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('paste', onPaste);
    };
  }, [handleImageBlob, onClose, submitting]);

  const respond = async (approve: boolean) => {
    if (!session || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await window.steamDock.guard.respondLoginApproval({
        entryId: entry.id,
        clientId: session.clientId,
        version: session.version,
        approve,
        persist,
      });
      if (res.ok) {
        onApproved(approve);
      } else {
        setError(res.error);
        setSubmitting(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const loc = session ? [session.city, session.state, session.country].filter(Boolean).join(', ') : '';

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="modal" style={{ maxWidth: 460 }}>
        <div className="modal-header">
          <h2 className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <QrCode size={16} style={{ color: 'var(--indigo)' }} />
            <span>{l('Подтвердить QR-вход', 'Approve QR sign-in')}</span>
          </h2>
          <button type="button" className="icon-btn" onClick={onClose} disabled={submitting}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {!session ? (
            <>
              <div
                className={`guard-dropzone compact ${dragging ? 'is-dragging' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) void handleImageBlob(file);
                }}
                onClick={() => fileInputRef.current?.click()}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleImageBlob(file);
                    e.currentTarget.value = '';
                  }}
                />
                {decoding || inspecting ? (
                  <Loader2 size={20} className="spin" style={{ color: 'var(--indigo)' }} />
                ) : (
                  <ImageUp size={20} style={{ color: 'var(--text-secondary)' }} />
                )}
                <div className="guard-dropzone-title">
                  {decoding
                    ? l('Распознаю QR-код…', 'Decoding QR code…')
                    : inspecting
                      ? l('Запрашиваю данные входа…', 'Fetching login session info…')
                      : l('Вставьте скриншот QR (Ctrl+V) или выберите файл', 'Paste a QR screenshot (Ctrl+V) or drop image')}
                </div>
                <div className="guard-dropzone-sub">
                  <ClipboardPaste size={11} style={{ verticalAlign: -1, marginRight: 4 }} />
                  {l(
                    'Win+Shift+S на экране входа Steam → Ctrl+V прямо в это окно.',
                    'Take a screenshot of the Steam QR code, then press Ctrl+V here.',
                  )}
                </div>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="qr-url-input">
                  <span>{l('Или вставьте ссылку QR вручную', 'Or paste QR URL directly')}</span>
                </label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    id="qr-url-input"
                    className="input mono"
                    value={qrUrl}
                    onChange={(e) => setQrUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && qrUrl.trim()) {
                        e.preventDefault();
                        void inspectUrl(qrUrl);
                      }
                    }}
                    placeholder="https://s.team/q/1/..."
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={!qrUrl.trim() || inspecting || decoding}
                    onClick={() => void inspectUrl(qrUrl)}
                  >
                    {l('Проверить', 'Inspect')}
                  </button>
                </div>
              </div>
            </>
          ) : (
            <div className="guard-qr-preview">
              <div className="guard-qr-device-head">
                <div className="guard-login-icon">
                  {session.platformType === 'mobile' ? (
                    <Smartphone size={16} />
                  ) : session.platformType === 'web' ? (
                    <Globe size={16} />
                  ) : (
                    <Monitor size={16} />
                  )}
                </div>
                <div>
                  <div className="guard-info-title">{session.deviceFriendlyName}</div>
                  <div className="guard-info-desc">
                    {l('Аккаунт', 'Account')}: <strong>{entry.label}</strong>
                  </div>
                </div>
              </div>

              {(session.locationMismatch || session.highUsageLogin) && (
                <div className="guard-pending-banner">
                  <AlertTriangle size={14} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                  <span>
                    {session.highUsageLogin
                      ? l(
                          'Steam отметил подозрительно частые попытки входа с этого адреса.',
                          'Steam flagged unusual login volume from this location.',
                        )
                      : l(
                          'Местоположение запроса отличается от вашего текущего IP.',
                          'Request location differs from your current IP.',
                        )}
                  </span>
                </div>
              )}

              <div className="guard-kv-list">
                {loc && (
                  <div className="guard-kv-row">
                    <span className="guard-kv-label">
                      <MapPin size={11} style={{ verticalAlign: -1, marginRight: 4 }} />
                      {l('Локация', 'Location')}
                    </span>
                    <span className="guard-kv-val">{loc}</span>
                  </div>
                )}
                {session.ip && (
                  <div className="guard-kv-row">
                    <span className="guard-kv-label">IP</span>
                    <span className="guard-kv-val mono">{session.ip}</span>
                  </div>
                )}
                <div className="guard-kv-row">
                  <span className="guard-kv-label">{l('История', 'History')}</span>
                  <span className="guard-kv-val">
                    {session.loginHistory === 'seen'
                      ? l('Ранее использовалось', 'Previously used')
                      : session.loginHistory === 'new'
                        ? l('Новое место / устройство', 'New location / device')
                        : '—'}
                  </span>
                </div>
              </div>

              <label className="guard-checkbox-row">
                <input
                  type="checkbox"
                  checked={persist}
                  disabled={submitting}
                  onChange={(e) => setPersist(e.target.checked)}
                />
                <span>{l('Запомнить вход на этом устройстве', 'Keep signed in on this device')}</span>
              </label>
            </div>
          )}

          {error && (
            <div className="form-error" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <span>{error}</span>
              {needsMobile && (
                <button
                  type="button"
                  className="btn btn-secondary guard-btn-sm"
                  onClick={() => {
                    onClose();
                    onNeedMobileSession();
                  }}
                >
                  {l('Подключить', 'Connect')}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="modal-footer">
          {session ? (
            <>
              <button
                type="button"
                className="btn btn-danger"
                disabled={submitting}
                onClick={() => void respond(false)}
              >
                <X size={13.5} />
                <span>{l('Отклонить', 'Deny')}</span>
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={submitting}
                onClick={() => void respond(true)}
              >
                {submitting ? <Loader2 size={13.5} className="spin" /> : <Check size={13.5} />}
                <span>{l('Подтвердить вход', 'Approve sign-in')}</span>
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              {l('Закрыть', 'Close')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
