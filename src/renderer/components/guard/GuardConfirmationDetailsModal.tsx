import type { ConfirmationDetailsView, SteamConfirmationView } from '@shared/types';
import { AlertTriangle, Check, Loader2, Package, User, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { formatDateTime } from './guardAvatar';

interface GuardConfirmationDetailsModalProps {
  item: SteamConfirmationView;
  busy: boolean;
  onRespond: (item: SteamConfirmationView, op: 'allow' | 'cancel') => void;
  onClose: () => void;
}

export const GuardConfirmationDetailsModal = ({
  item,
  busy,
  onRespond,
  onClose,
}: GuardConfirmationDetailsModalProps) => {
  const { lang, l } = useI18n();
  const [loading, setLoading] = useState(true);
  const [details, setDetails] = useState<ConfirmationDetailsView | null>(null);
  const [brokenIcons, setBrokenIcons] = useState<ReadonlySet<string>>(() => new Set());
  const markBroken = (src: string) => setBrokenIcons((prev) => new Set(prev).add(src));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setDetails(null);
    setBrokenIcons(new Set());
    void window.steamDock.guard
      .confirmationDetails(item.entryId, item.id)
      .then((res) => {
        if (!alive) return;
        if (res.ok) setDetails(res.details);
        else setError(res.error);
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [item.entryId, item.id]);

  const marketIcon = [details?.itemIcon, item.icon].find((src) => src && !brokenIcons.has(src));

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="guard-confirmation-title">
        <div className="modal-header">
          <div style={{ minWidth: 0 }}>
            <h2 id="guard-confirmation-title" className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className={`guard-kind-pill kind-${item.kind}`}>{item.typeName}</span>
              <span className="truncate">{item.headline}</span>
            </h2>
            <div className="guard-details-sub">
              <span>{item.entryLabel}</span>
              <span>{formatDateTime(item.creationTime, lang)}</span>
              <span className="mono">#{item.id}</span>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={busy}
            aria-label={l('Закрыть', 'Close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body modal-body-scroll">
          {item.summary.length > 0 && (
            <div className="guard-details-summary">
              {item.summary.map((line, i) => (
                <div key={i}>{line}</div>
              ))}
            </div>
          )}

          {details?.parseWarning && (
            <div className="guard-pending-banner" role="status">
              <AlertTriangle size={14} style={{ color: 'var(--amber)', flexShrink: 0 }} />
              <span>{details.parseWarning}</span>
            </div>
          )}

          {loading ? (
            <div className="guard-empty-inline" style={{ padding: '28px 0' }}>
              <Loader2 size={18} className="spin" />
              <span>{l('Загрузка деталей из Steam…', 'Loading details from Steam…')}</span>
            </div>
          ) : error ? (
            <div className="form-error">{error}</div>
          ) : details?.kind === 'trade' ? (
            <div className="guard-trade-details">
              {details.partnerName && (
                <div className="guard-trade-partner">
                  {details.partnerAvatar && !brokenIcons.has(details.partnerAvatar) ? (
                    <img
                      src={details.partnerAvatar} alt="" className="guard-partner-avatar"
                      onError={(e) => markBroken(e.currentTarget.getAttribute('src')!)}
                    />
                  ) : <User size={20} aria-hidden="true" />}
                  <div>
                    <div className="guard-kv-label">{l('Партнёр обмена', 'Trade partner')}</div>
                    <div className="guard-kv-val">{details.partnerName}</div>
                  </div>
                </div>
              )}

              {details.tradeMessage && (
                <blockquote className="guard-trade-quote">{details.tradeMessage}</blockquote>
              )}

              {(details.tradeWarning ||
                (details.giveItems.length > 0 && details.receiveItems.length === 0)) && (
                <div className="guard-pending-banner">
                  <AlertTriangle size={14} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                  <span>
                    {details.tradeWarning ||
                      l(
                        'Вы передаёте предметы без получения чего-либо взамен (подарок).',
                        'You are giving items away without receiving anything in return.',
                      )}
                  </span>
                </div>
              )}

              <div className="guard-trade-cols">
                <div className="guard-trade-col">
                  <div className="guard-trade-col-head give">
                    {l('Вы отдаёте', 'You give')} ({details.giveItems.length})
                  </div>
                  {details.giveItems.length === 0 ? (
                    <div className="guard-trade-empty">{l('Ничего', 'Nothing')}</div>
                  ) : (
                    <div className="guard-items-grid">
                      {details.giveItems.map((it, i) => (
                        <div
                          key={i}
                          className="guard-econ-item"
                          style={it.rarityColor ? { borderColor: it.rarityColor } : undefined}
                        >
                          {it.icon && !brokenIcons.has(it.icon) ? (
                            <img src={it.icon} alt="" onError={() => markBroken(it.icon!)} />
                          ) : (
                            <Package size={16} style={{ color: 'var(--text-muted)' }} />
                          )}
                          <span className="guard-econ-name">{it.name}</span>
                          {it.amount && <span className="guard-econ-amt">×{it.amount}</span>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="guard-trade-col">
                  <div className="guard-trade-col-head receive">
                    {l('Вы получаете', 'You receive')} ({details.receiveItems.length})
                  </div>
                  {details.receiveItems.length === 0 ? (
                    <div className="guard-trade-empty">{l('Ничего', 'Nothing')}</div>
                  ) : (
                    <div className="guard-items-grid">
                      {details.receiveItems.map((it, i) => (
                        <div
                          key={i}
                          className="guard-econ-item"
                          style={it.rarityColor ? { borderColor: it.rarityColor } : undefined}
                        >
                          {it.icon && !brokenIcons.has(it.icon) ? (
                            <img src={it.icon} alt="" onError={() => markBroken(it.icon!)} />
                          ) : (
                            <Package size={16} style={{ color: 'var(--text-muted)' }} />
                          )}
                          <span className="guard-econ-name">{it.name}</span>
                          {it.amount && <span className="guard-econ-amt">×{it.amount}</span>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : details?.kind === 'market' ? (
            <div className="guard-market-details">
              <div className="guard-market-item-card">
                {marketIcon ? (
                  <img src={marketIcon} alt="" className="guard-market-img" onError={() => markBroken(marketIcon)} />
                ) : <Package size={20} aria-hidden="true" />}
                <div>
                  <div className="guard-kv-val">{details.itemName || item.headline}</div>
                  {details.itemGame && <div className="guard-kv-label">{details.itemGame}</div>}
                </div>
              </div>
              {(details.youReceive || details.buyerPays) && (
                <div className="guard-kv-list">
                  {details.youReceive && (
                    <div className="guard-kv-row">
                      <span>{details.youReceive}</span>
                    </div>
                  )}
                  {details.buyerPays && (
                    <div className="guard-kv-row">
                      <span>{details.buyerPays}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : details && details.lines.length > 0 ? (
            <div className="guard-generic-lines">
              {details.lines.map((line, i) => (
                <p key={i}>{line}</p>
              ))}
            </div>
          ) : null}
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => onRespond(item, 'cancel')}
          >
            <X size={13.5} />
            <span>{item.cancelLabel}</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => onRespond(item, 'allow')}
          >
            {busy ? <Loader2 size={13.5} className="spin" /> : <Check size={13.5} />}
            <span>{item.acceptLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
