import type {
  ConfirmationKind,
  GuardFetchError,
  PendingLoginApprovalView,
  SteamConfirmationView,
} from '@shared/types';
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  CheckCircle2,
  Globe,
  Key,
  Loader2,
  MapPin,
  Monitor,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShoppingBag,
  Smartphone,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from './guardAvatar';

type CategoryFilter = 'all' | 'logins' | 'trade' | 'market' | 'other';

interface GuardConfirmationsPaneProps {
  mode: 'single' | 'inbox';
  confirmations: SteamConfirmationView[];
  loginApprovals: PendingLoginApprovalView[];
  confirmationsError: GuardFetchError | null;
  loginApprovalsError: GuardFetchError | null;
  inboxWarning?: string | null;
  loading: boolean;
  fetchedAt: number | null;
  busyKeys: ReadonlySet<string>;
  batchBusy: boolean;
  onRefresh: () => void;
  onInspectDetails: (item: SteamConfirmationView) => void;
  onRespondConfirmation: (item: SteamConfirmationView, op: 'allow' | 'cancel') => void;
  onRespondBatch: (items: SteamConfirmationView[], op: 'allow' | 'cancel') => void;
  onRespondLogin: (item: PendingLoginApprovalView, approve: boolean, persist: boolean) => void;
  onConnectMobileSession?: () => void;
  onReplaceMafile?: () => void;
  onJumpToEntry?: (entryId: string) => void;
}

const kindIcon = (kind: ConfirmationKind) => {
  switch (kind) {
    case 'trade':
      return <ArrowLeftRight size={14} />;
    case 'market':
      return <ShoppingBag size={14} />;
    case 'api_key':
      return <Key size={14} />;
    case 'phone':
      return <Smartphone size={14} />;
    case 'family':
      return <Users size={14} />;
    case 'recovery':
      return <ShieldAlert size={14} />;
    default:
      return <Shield size={14} />;
  }
};

const platformIcon = (platform: PendingLoginApprovalView['platformType']) => {
  switch (platform) {
    case 'mobile':
      return <Smartphone size={15} />;
    case 'web':
      return <Globe size={15} />;
    default:
      return <Monitor size={15} />;
  }
};

const itemKey = (c: SteamConfirmationView) => `${c.entryId}:${c.id}`;

export const GuardConfirmationsPane = ({
  mode,
  confirmations,
  loginApprovals,
  confirmationsError,
  loginApprovalsError,
  inboxWarning,
  loading,
  fetchedAt,
  busyKeys,
  batchBusy,
  onRefresh,
  onInspectDetails,
  onRespondConfirmation,
  onRespondBatch,
  onRespondLogin,
  onConnectMobileSession,
  onReplaceMafile,
  onJumpToEntry,
}: GuardConfirmationsPaneProps) => {
  const { lang, l } = useI18n();
  const [filter, setFilter] = useState<CategoryFilter>('all');
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [persistMap, setPersistMap] = useState<Record<string, boolean>>({});
  const [brokenIcons, setBrokenIcons] = useState<ReadonlySet<string>>(() => new Set());

  const counts = useMemo(() => {
    let trade = 0;
    let market = 0;
    let other = 0;
    for (const c of confirmations) {
      if (c.kind === 'trade') trade++;
      else if (c.kind === 'market') market++;
      else other++;
    }
    return {
      all: confirmations.length + loginApprovals.length,
      logins: loginApprovals.length,
      trade,
      market,
      other,
    };
  }, [confirmations, loginApprovals]);

  const showFilterBar =
    [counts.logins > 0, counts.trade > 0, counts.market > 0, counts.other > 0].filter(Boolean)
      .length >= 2;

  const activeFilter: CategoryFilter =
    filter !== 'all' && counts[filter] === 0 ? 'all' : filter;

  const visibleLogins =
    activeFilter === 'all' || activeFilter === 'logins' ? loginApprovals : [];
  const visibleConfs = useMemo(() => {
    if (activeFilter === 'logins') return [];
    if (activeFilter === 'all') return confirmations;
    if (activeFilter === 'trade') return confirmations.filter((c) => c.kind === 'trade');
    if (activeFilter === 'market') return confirmations.filter((c) => c.kind === 'market');
    return confirmations.filter((c) => c.kind !== 'trade' && c.kind !== 'market');
  }, [confirmations, activeFilter]);

  const tradeMarketConfs = visibleConfs.filter((c) => c.kind === 'trade' || c.kind === 'market');
  const securityConfs = visibleConfs.filter((c) => c.kind !== 'trade' && c.kind !== 'market');
  const selectableItems = tradeMarketConfs.filter((c) => !busyKeys.has(itemKey(c)));
  const selectedItems = selectableItems.filter((c) => selected.has(itemKey(c)));
  const allVisibleSelected = selectableItems.length > 0 && selectedItems.length === selectableItems.length;

  const toggleOne = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllVisible = () => {
    if (allVisibleSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(selectableItems.map(itemKey)));
    }
  };

  const handleBatch = (op: 'allow' | 'cancel') => {
    if (selectedItems.length === 0 || batchBusy) return;
    onRespondBatch(selectedItems, op);
    setSelected(new Set());
  };

  const renderMissingState = (err: GuardFetchError, loginError = false) => {
    if (err.code === 'NO_IDENTITY_SECRET') {
      return (
        <div className="guard-callout">
          <div className="guard-callout-body">
            <strong>{l('Только генерация кодов (TOTP)', 'Code generation only (TOTP)')}</strong>
            <p>
              {l(
                'Для просмотра и подтверждения трейдов и маркета нужен identity_secret из полного .maFile.',
                'Trade and market confirmations require identity_secret from a full .maFile.',
              )}
            </p>
          </div>
          {onReplaceMafile && (
            <button type="button" className="btn btn-secondary guard-btn-sm" onClick={onReplaceMafile}>
              <Upload size={12.5} />
              <span>{l('Заменить .maFile', 'Replace .maFile')}</span>
            </button>
          )}
        </div>
      );
    }
    if (err.code === 'NO_SESSION' || err.code === 'TOKEN_EXPIRED' || err.code === 'NEEDS_MOBILE_SESSION') {
      return (
        <div className="guard-callout warn">
          <div className="guard-callout-body">
            <strong>
              {err.code === 'TOKEN_EXPIRED'
                ? l('Сессия Steam истекла', 'Steam session expired')
                : l('Нужна сессия Steam', 'Steam session required')}
            </strong>
            <p>{err.message}</p>
          </div>
          {onConnectMobileSession && (
            <button
              type="button"
              className="btn btn-primary guard-btn-sm"
              onClick={onConnectMobileSession}
            >
              <span>{l('Подключить', 'Connect')}</span>
            </button>
          )}
        </div>
      );
    }
    return (
      <div className="guard-callout danger">
        <div className="guard-callout-body">
          <strong>
            {loginError
              ? l('Не удалось загрузить запросы входа', 'Could not load sign-in requests')
              : l('Не удалось загрузить подтверждения', 'Could not load confirmations')}
          </strong>
          <p>{err.message}</p>
        </div>
        <button type="button" className="btn btn-secondary guard-btn-sm" onClick={onRefresh} disabled={loading}>
          <RefreshCw size={12.5} />
          <span>{l('Повторить', 'Retry')}</span>
        </button>
      </div>
    );
  };

  const renderConfirmation = (c: SteamConfirmationView, selectable: boolean) => {
    const key = itemKey(c);
    const busy = busyKeys.has(key) || batchBusy;
    const checked = selectable && selected.has(key);
    const showImg = Boolean(c.icon && !brokenIcons.has(key));

    return (
      <div
        key={key}
        className={`guard-conf-row ${selectable ? '' : 'guard-conf-security'} ${checked ? 'is-checked' : ''}`}
        onClick={() => onInspectDetails(c)}
      >
        {selectable && (
          <label
            className="guard-conf-check"
            onClick={(e) => e.stopPropagation()}
          >
            <input
              type="checkbox"
              checked={checked}
              disabled={busy}
              onChange={() => toggleOne(key)}
              aria-label={l(`Выбрать ${c.headline}`, `Select ${c.headline}`)}
            />
          </label>
        )}

        <div className={`guard-conf-thumb kind-${c.kind}`}>
          {showImg ? (
            <img
              src={c.icon!}
              alt=""
              loading="lazy"
              onError={() =>
                setBrokenIcons((prev) => new Set(prev).add(key))
              }
            />
          ) : (
            kindIcon(c.kind)
          )}
        </div>

        <div className="guard-conf-body">
          <div className="guard-conf-top">
            <span className={`guard-kind-pill kind-${c.kind}`}>{c.typeName}</span>
            {mode === 'inbox' && (
              <button
                type="button"
                className="guard-acc-tag"
                onClick={(e) => {
                  e.stopPropagation();
                  onJumpToEntry?.(c.entryId);
                }}
              >
                {c.entryLabel}
              </button>
            )}
            <button
              type="button"
              className="guard-conf-headline guard-conf-details-trigger"
              aria-label={l(`Детали: ${c.headline}`, `Details: ${c.headline}`)}
              onClick={(e) => {
                e.stopPropagation();
                onInspectDetails(c);
              }}
            >
              {c.headline}
            </button>
          </div>
          {c.summary.length > 0 && (
            <div className="guard-conf-summary">{c.summary.join(' — ')}</div>
          )}
        </div>

        <span className="guard-conf-time">
          {formatRelativeTime(c.creationTime, lang)}
        </span>

        <div
          className="guard-row-actions"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="icon-btn danger guard-act-btn"
            disabled={busy}
            onClick={() => onRespondConfirmation(c, 'cancel')}
            title={c.cancelLabel}
            aria-label={`${c.cancelLabel}: ${c.headline}`}
          >
            <X size={14} />
          </button>
          <button
            type="button"
            className="icon-btn ok guard-act-btn"
            disabled={busy}
            onClick={() => onRespondConfirmation(c, 'allow')}
            title={c.acceptLabel}
            aria-label={`${c.acceptLabel}: ${c.headline}`}
          >
            {busyKeys.has(key) ? (
              <Loader2 size={13} className="spin" />
            ) : (
              <Check size={14} />
            )}
          </button>
        </div>
      </div>
    );
  };

  const totalVisible = visibleLogins.length + visibleConfs.length;
  const showLoginError =
    mode === 'single' && loginApprovalsError &&
    (loginApprovalsError.code !== confirmationsError?.code ||
      loginApprovalsError.message !== confirmationsError?.message);

  return (
    <div className="guard-pane">
      {inboxWarning && (
        <div className="guard-pending-banner" role="status">
          <AlertTriangle size={14} style={{ color: 'var(--amber)', flexShrink: 0 }} />
          <span>
            {l('Проверка выполнена частично', 'Some accounts could not be fully checked')}
            {' · '}{inboxWarning}
          </span>
        </div>
      )}

      {showFilterBar && (
        <div className="guard-filter-strip" role="tablist">
          {(
            [
              ['all', l('Все', 'All'), counts.all],
              ['logins', l('Входы', 'Logins'), counts.logins],
              ['trade', l('Трейды', 'Trades'), counts.trade],
              ['market', l('Маркет', 'Market'), counts.market],
              ['other', l('Безопасность', 'Security'), counts.other],
            ] as const
          )
            .filter(([id, , count]) => id === 'all' || count > 0)
            .map(([id, label, count]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={activeFilter === id}
                className={`guard-filter-chip ${activeFilter === id ? 'active' : ''}`}
                onClick={() => {
                  setFilter(id);
                  setSelected(new Set());
                }}
              >
                <span>{label}</span>
                <span className="guard-filter-num">{count}</span>
              </button>
            ))}
        </div>
      )}

      {mode === 'single' && confirmationsError && renderMissingState(confirmationsError)}
      {showLoginError && renderMissingState(loginApprovalsError, true)}

      {loading && totalVisible === 0 && !confirmationsError ? (
        <div className="guard-empty-inline">
          <Loader2 size={18} className="spin" style={{ color: 'var(--text-muted)' }} />
          <span>{l('Загрузка подтверждений…', 'Loading confirmations…')}</span>
        </div>
      ) : totalVisible === 0 && !confirmationsError && !loginApprovalsError && !inboxWarning ? (
        <div className="guard-empty-inline">
          <CheckCircle2 size={20} style={{ color: 'var(--ok)', opacity: 0.85 }} />
          <div className="guard-empty-inline-text">
            <strong>
              {fetchedAt === null
                ? l('Нажмите «Обновить», чтобы проверить подтверждения', 'Click Refresh to check confirmations')
                : l('Ожидающих подтверждений нет', 'No pending confirmations')}
            </strong>
            {fetchedAt !== null && (
              <span>
                {l('Обновлено', 'Updated')}: {formatRelativeTime(fetchedAt, lang)}
              </span>
            )}
          </div>
          <button
            type="button"
            className="btn btn-secondary guard-btn-sm"
            onClick={onRefresh}
            disabled={loading}
          >
            <RefreshCw size={12.5} className={loading ? 'spin' : ''} />
            <span>{l('Обновить', 'Refresh')}</span>
          </button>
        </div>
      ) : (
        <>
          {visibleLogins.length > 0 && (
            <section className="guard-section">
              <div className="guard-section-head">
                <span className="guard-section-title">
                  {l('Запросы входа', 'Sign-in requests')} ({visibleLogins.length})
                </span>
              </div>
              <div className="guard-card-list">
                {visibleLogins.map((req) => {
                  const key = `login:${req.entryId}:${req.clientId}`;
                  const busy = busyKeys.has(key);
                  const persist = persistMap[key] ?? req.requestedPersistence === 'persistent';
                  const locationParts = [req.city, req.state, req.country].filter(Boolean);
                  const locationStr = locationParts.join(', ');

                  return (
                    <div key={key} className="guard-login-card">
                      <div className="guard-login-icon">{platformIcon(req.platformType)}</div>
                      <div className="guard-login-body">
                        <div className="guard-login-title-row">
                          <span className="guard-login-device">{req.deviceFriendlyName}</span>
                          {mode === 'inbox' && (
                            <button
                              type="button"
                              className="guard-acc-tag"
                              onClick={() => onJumpToEntry?.(req.entryId)}
                            >
                              {req.entryLabel}
                            </button>
                          )}
                          {req.locationMismatch && (
                            <span className="guard-badge warn">
                              <AlertTriangle size={10.5} />
                              <span>{l('Другой регион', 'Location mismatch')}</span>
                            </span>
                          )}
                          {req.highUsageLogin && (
                            <span className="guard-badge danger">
                              <AlertTriangle size={10.5} />
                              <span>{l('Подозрительный вход', 'Unusual activity')}</span>
                            </span>
                          )}
                          {req.loginHistory === 'new' && !req.locationMismatch && (
                            <span className="guard-badge">{l('Новое устройство', 'New device')}</span>
                          )}
                        </div>
                        <div className="guard-login-meta">
                          {locationStr && (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                              <MapPin size={11} />
                              {locationStr}
                            </span>
                          )}
                          {req.ip && <span className="mono">{req.ip}</span>}
                          <label className="guard-checkbox-inline">
                            <input
                              type="checkbox"
                              checked={persist}
                              disabled={busy}
                              onChange={(e) =>
                                setPersistMap((prev) => ({ ...prev, [key]: e.target.checked }))
                              }
                            />
                            <span>{l('Запомнить', 'Remember')}</span>
                          </label>
                        </div>
                      </div>
                      <div className="guard-row-actions">
                        <button
                          type="button"
                          className="btn btn-ghost guard-btn-icon-danger"
                          disabled={busy}
                          onClick={() => onRespondLogin(req, false, persist)}
                          title={l('Отклонить вход', 'Deny sign-in')}
                        >
                          <X size={13.5} />
                          <span>{l('Отклонить', 'Deny')}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary guard-btn-sm"
                          disabled={busy}
                          onClick={() => onRespondLogin(req, true, persist)}
                        >
                          {busy ? <Loader2 size={12.5} className="spin" /> : <Check size={13} />}
                          <span>{l('Разрешить', 'Approve')}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {tradeMarketConfs.length > 0 && (
            <section className="guard-section">
              <div className="guard-section-head">
                <label className="guard-checkbox-inline guard-select-all">
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={toggleAllVisible}
                    disabled={batchBusy || selectableItems.length === 0}
                    aria-label={l('Выбрать все трейды и маркет', 'Select all trades and market confirmations')}
                  />
                  <span>
                    {selectedItems.length > 0
                      ? l(`Выбрано: ${selectedItems.length}`, `Selected: ${selectedItems.length}`)
                      : l(
                          `Трейды и маркет (${tradeMarketConfs.length})`,
                          `Trades & market (${tradeMarketConfs.length})`,
                        )}
                  </span>
                </label>

                {selectedItems.length > 0 ? (
                  <div className="guard-batch-actions">
                    <button
                      type="button"
                      className="btn btn-danger guard-btn-sm"
                      disabled={batchBusy}
                      onClick={() => handleBatch('cancel')}
                    >
                      <X size={12.5} />
                      <span>
                        {l('Отклонить', 'Cancel')} ({selectedItems.length})
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary guard-btn-sm"
                      disabled={batchBusy}
                      onClick={() => handleBatch('allow')}
                    >
                      {batchBusy ? <Loader2 size={12.5} className="spin" /> : <Check size={12.5} />}
                      <span>
                        {l('Принять', 'Accept')} ({selectedItems.length})
                      </span>
                    </button>
                  </div>
                ) : (
                  fetchedAt !== null && (
                    <span className="guard-updated-at">
                      {formatRelativeTime(fetchedAt, lang)}
                    </span>
                  )
                )}
              </div>

              <div className="guard-card-list">
                {tradeMarketConfs.map((c) => renderConfirmation(c, true))}
              </div>
            </section>
          )}
          {securityConfs.length > 0 && (
            <section className="guard-section" aria-label={l('Подтверждения безопасности', 'Security confirmations')}>
              <div className="guard-section-head">
                <span className="guard-badge warn">
                  <ShieldAlert size={12} />
                  {l('Подтверждения безопасности', 'Security confirmations')} ({securityConfs.length})
                </span>
              </div>
              <div className="guard-card-list">
                {securityConfs.map((c) => renderConfirmation(c, false))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
};
