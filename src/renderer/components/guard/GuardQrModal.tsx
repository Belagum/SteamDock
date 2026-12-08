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

  const inspectSeqRef = useRef(0);
  const operationRef = useRef<'inspect' | 'submit' | null>(null);
  const sessionRef = useRef<PendingLoginApprovalView | null>(null);

  useEffect(() => () => { inspectSeqRef.current++; }, []);

  const beginInspection = useCallback(() => {
    if (operationRef.current) return null;
    operationRef.current = 'inspect';
    sessionRef.current = null;
    setSession(null);
    setError(null);
    setNeedsMobile(false);
    return ++inspectSeqRef.current;
  }, []);

  const inspectUrl = useCallback(async (raw: string, seq: number) => {
    const extracted = extractSteamQrUrl(raw);
    if (!extracted) {
      setError(l(
        'Не найдена ссылка QR Steam (формат https://s.team/q/...)',
        'No Steam QR link found (expected https://s.team/q/...)',
      ));
      return;
    }
    setQrUrl(extracted);
    setInspecting(true);
    try {
      const res = await window.steamDock.guard.inspectQr(entry.id, extracted);
      if (seq !== inspectSeqRef.current) return;
      if (res.ok) {
        sessionRef.current = res.session;
        setSession(res.session);
        setPersist(res.session.requestedPersistence === 'persistent');
      } else {
        setError(res.error);
        setNeedsMobile(res.errorCode === 'NEEDS_MOBILE_SESSION' || res.errorCode === 'NO_SESSION');
      }
    } catch (err) {
      if (seq === inspectSeqRef.current) {
        sessionRef.current = null;
        setSession(null);
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === inspectSeqRef.current) setInspecting(false);
    }
  }, [entry.id, l]);

  const handleInspectUrl = async () => {
    const seq = beginInspection();
    if (seq === null) return;
    try {
      await inspectUrl(qrUrl, seq);
    } finally {
      if (seq === inspectSeqRef.current) operationRef.current = null;
    }
  };

  const handleImageBlob = useCallback(async (blob: Blob) => {
    const seq = beginInspection();
    if (seq === null) return;
    setDecoding(true);
    try {
      const decoded = await decodeQrFromImageBlob(blob);
      if (seq !== inspectSeqRef.current) return;
      setDecoding(false);
      if (!decoded) {
        setError(l(
          'QR-код на изображении не распознан. Попробуйте более чёткий скриншот области с QR.',
          'Could not decode a QR code from this image. Try cropping closer to the QR code.',
        ));
      } else if (!decoded.steamUrl) {
        setError(l('QR-код не содержит ссылку входа Steam.', 'The QR code does not contain a Steam sign-in link.'));
      } else {
        await inspectUrl(decoded.steamUrl, seq);
      }
    } catch {
      if (seq === inspectSeqRef.current) {
        setError(l('Не удалось обработать изображение', 'Could not decode image file'));
      }
    } finally {
      if (seq === inspectSeqRef.current) {
        setDecoding(false);
        operationRef.current = null;
      }
    }
  }, [beginInspection, inspectUrl, l]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && operationRef.current !== 'submit') onClose();
    };
    const onPaste = (e: ClipboardEvent) => {
      if (operationRef.current) return;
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
  }, [handleImageBlob, onClose]);

  const respond = async (approve: boolean) => {
    if (!session || session !== sessionRef.current || operationRef.current) return;
    operationRef.current = 'submit';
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
      }
    } catch (err) {
      sessionRef.current = null;
      setSession(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      operationRef.current = null;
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
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="guard-qr-title" style={{ maxWidth: 460 }}>
        <div className="modal-header">
          <h2 id="guard-qr-title" className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <QrCode size={16} style={{ color: 'var(--indigo)' }} />
            <span>{l('Подтвердить QR-вход', 'Approve QR sign-in')}</span>
          </h2>
          <button type="button" className="icon-btn" onClick={onClose} disabled={submitting} aria-label={l('Закрыть', 'Close')}>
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
                  if (!operationRef.current) setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file && !operationRef.current) void handleImageBlob(file);
                }}
                onClick={() => { if (!operationRef.current) fileInputRef.current?.click(); }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file && !operationRef.current) void handleImageBlob(file);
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
                    disabled={submitting || inspecting || decoding}
                    onChange={(e) => setQrUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && qrUrl.trim() && !operationRef.current) {
                        e.preventDefault();
                        void handleInspectUrl();
                      }
                    }}
                    placeholder="https://s.team/q/1/..."
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={!qrUrl.trim() || submitting || inspecting || decoding}
                    onClick={() => void handleInspectUrl()}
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
