import type { AuthorizedDeviceView, GuardFetchError } from '@shared/types';
import {
  Globe,
  Loader2,
  LogOut,
  MapPin,
  Monitor,
  RefreshCw,
  Smartphone,
} from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '../../i18n';
import { formatDateTime } from './guardAvatar';

interface GuardDevicesPaneProps {
  devices: AuthorizedDeviceView[] | null;
  loading: boolean;
  error: GuardFetchError | null;
  revokingIds: ReadonlySet<string>;
  onRefresh: () => void;
  onRevoke: (device: AuthorizedDeviceView, action: 'logout' | 'permanent') => void;
  onConnectSession?: () => void;
}

const deviceIcon = (platform: AuthorizedDeviceView['platformType']) => {
  switch (platform) {
    case 'mobile':
      return <Smartphone size={15} />;
    case 'web':
      return <Globe size={15} />;
    default:
      return <Monitor size={15} />;
  }
};

const platformLabel = (
  platform: AuthorizedDeviceView['platformType'],
  l: (ru: string, en: string) => string,
) => {
  switch (platform) {
    case 'mobile':
      return l('Мобильное приложение', 'Mobile app');
    case 'web':
      return l('Браузер', 'Web browser');
    case 'client':
      return l('Клиент Steam', 'Steam client');
    default:
      return l('Устройство', 'Device');
  }
};

export const GuardDevicesPane = ({
  devices,
  loading,
  error,
  revokingIds,
  onRefresh,
  onRevoke,
  onConnectSession,
}: GuardDevicesPaneProps) => {
  const { lang, l } = useI18n();
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  if (loading && !devices) {
    return (
      <div className="guard-pane">
        <div className="guard-empty-inline">
          <Loader2 size={18} className="spin" />
          <span>{l('Загрузка активных устройств…', 'Loading authorized devices…')}</span>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="guard-pane">
        <div className={`guard-callout ${error.code === 'NO_SESSION' || error.code === 'NEEDS_MOBILE_SESSION' ? 'warn' : 'danger'}`}>
          <div className="guard-callout-body">
            <strong>{l('Не удалось получить список устройств', 'Could not load authorized devices')}</strong>
            <p>{error.message}</p>
          </div>
          {onConnectSession && (error.code === 'NO_SESSION' || error.code === 'NEEDS_MOBILE_SESSION' || error.code === 'TOKEN_EXPIRED') ? (
            <button type="button" className="btn btn-primary guard-btn-sm" onClick={onConnectSession}>
              {l('Подключить', 'Connect')}
            </button>
          ) : (
            <button type="button" className="btn btn-secondary guard-btn-sm" onClick={onRefresh}>
              <RefreshCw size={12.5} />
              <span>{l('Повторить', 'Retry')}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  if (!devices) {
    return (
      <div className="guard-pane">
        <div className="guard-empty-inline">
          <Monitor size={20} style={{ color: 'var(--text-muted)' }} />
          <div className="guard-empty-inline-text">
            <strong>{l('Авторизованные устройства', 'Authorized devices')}</strong>
            <span>
              {l(
                'Просмотр всех активных refresh-токенов Steam и отзыв лишних сессий.',
                'Inspect active Steam refresh tokens and revoke unwanted sessions.',
              )}
            </span>
          </div>
          <button type="button" className="btn btn-secondary guard-btn-sm" onClick={onRefresh}>
            <RefreshCw size={12.5} />
            <span>{l('Загрузить', 'Load')}</span>
          </button>
        </div>
      </div>
    );
  }

  if (devices.length === 0) {
    return (
      <div className="guard-pane">
        <div className="guard-empty-inline">
          <Monitor size={18} style={{ color: 'var(--text-muted)' }} />
          <span>{l('Активных устройств не найдено', 'No authorized devices found')}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="guard-pane">
      <div className="guard-section-head">
        <span className="guard-section-title">
          {l('Авторизованные устройства', 'Authorized devices')} ({devices.length})
        </span>
      </div>

      <div className="guard-card-list">
        {devices.map((dev) => {
          const seen = dev.lastSeen ?? dev.firstSeen;
          const loc = seen ? [seen.city, seen.state, seen.country].filter(Boolean).join(', ') : '';
          const isRevoking = revokingIds.has(dev.tokenId);
          const isConfirming = confirmingId === dev.tokenId;

          return (
            <div key={dev.tokenId} className={`guard-device-row ${dev.isCurrent ? 'is-current' : ''}`}>
              <div className="guard-login-icon">{deviceIcon(dev.platformType)}</div>
              <div className="guard-login-body">
                <div className="guard-login-title-row">
                  <span className="guard-login-device">{dev.description}</span>
                  <span className="guard-badge">{platformLabel(dev.platformType, l)}</span>
                  {dev.isCurrent && (
                    <span className="guard-badge ok">{l('Текущая', 'Current')}</span>
                  )}
                  {!dev.loggedIn && (
                    <span className="guard-badge">{l('Машина', 'Machine token')}</span>
                  )}
                </div>
                <div className="guard-login-meta">
                  {loc && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <MapPin size={11} />
                      {loc}
                    </span>
                  )}
                  {seen?.ip && <span className="mono">{seen.ip}</span>}
                  <span>
                    {formatDateTime(seen?.time ?? dev.timeUpdated, lang)}
                  </span>
                </div>
              </div>

              <div className="guard-row-actions">
                {isConfirming ? (
                  <div className="guard-inline-confirm">
                    <button
                      type="button"
                      className="btn btn-ghost guard-btn-sm"
                      disabled={isRevoking}
                      onClick={() => setConfirmingId(null)}
                    >
                      {l('Отмена', 'Cancel')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger guard-btn-sm"
                      disabled={isRevoking}
                      onClick={() => {
                        setConfirmingId(null);
                        onRevoke(dev, 'permanent');
                      }}
                    >
                      {isRevoking ? (
                        <Loader2 size={12} className="spin" />
                      ) : (
                        <LogOut size={12} />
                      )}
                      <span>{l('Отозвать', 'Revoke')}</span>
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-ghost guard-btn-icon-danger"
                    disabled={isRevoking}
                    onClick={() => setConfirmingId(dev.tokenId)}
                    title={
                      dev.isCurrent
                        ? l(
                            'Внимание: отзыв текущей сессии отключит этот токен',
                            'Warning: revoking the current session invalidates this token',
                          )
                        : l('Завершить и отозвать сессию', 'Sign out and revoke session')
                    }
                  >
                    <LogOut size={13} />
                    <span>{l('Завершить', 'Revoke')}</span>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
