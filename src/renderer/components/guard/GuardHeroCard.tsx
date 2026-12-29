import { encodeCs2FriendCode } from '@shared/cs2-friend-code';
import type { GuardEntryView } from '@shared/types';
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  KeyRound,
  LogIn,
  QrCode,
  RefreshCw,
} from 'lucide-react';
import { useMemo } from 'react';
import { useI18n } from '../../i18n';
import { Cs2FriendCodeButton } from '../Cs2FriendCodeButton';
import { Tooltip } from '../Tooltip';
import { guardAvatarStyleFor, guardInitialsFor } from './guardAvatar';
import { useGuardCopy } from './useGuardCopy';
import { useGuardRemainingSeconds } from './useGuardRemainingSeconds';

interface GuardHeroCardProps {
  entry: GuardEntryView;
  code: string | null;
  timeOffsetSec: number;
  timeSyncedAt: number | null;
  syncingTime: boolean;
  onSyncTime: () => void;
  onCopyCode: (code: string) => Promise<boolean>;
  onCopyCs2Code: (code: string) => Promise<boolean>;
  onOpenQr: () => void;
  onOpenConnectSession: () => void;
  onOpenPromote: () => void;
  onOpenFinalize: () => void;
  onLaunchSteam?: (skipWorkshop: boolean) => void;
  launchDisabled?: boolean;
}

const GuardTotpCard = ({
  code, timeOffsetSec, timeSyncedAt, syncingTime, onSyncTime, onCopyCode, onOpenQr,
}: Pick<GuardHeroCardProps, 'code' | 'timeOffsetSec' | 'timeSyncedAt' | 'syncingTime' |
  'onSyncTime' | 'onCopyCode' | 'onOpenQr'>) => {
  const { l } = useI18n();
  const { copied, copy: handleCopy } = useGuardCopy(code, onCopyCode);
  const remainingSeconds = useGuardRemainingSeconds(timeOffsetSec);
  const radius = 11;
  const circumference = 2 * Math.PI * radius;
  const pct = Math.max(0, Math.min(1, remainingSeconds / 30));
  const dashOffset = circumference * (1 - pct);
  const low = Boolean(code) && remainingSeconds <= 6;

  const formattedOffset =
    timeSyncedAt === null
      ? l('Лок.', 'Local')
      : timeOffsetSec === 0
        ? '±0s'
        : `${timeOffsetSec > 0 ? '+' : ''}${timeOffsetSec}s`;

  return (
    <div className={`guard-totp-stage ${low ? 'is-low' : ''} ${copied ? 'is-copied' : ''}`}>
      <button
        type="button"
        className="guard-totp-copy-area"
        onClick={handleCopy}
        disabled={!code}
        aria-label={l('Скопировать код Steam Guard', 'Copy Steam Guard code')}
      >
        <span key={code ?? 'empty'} className="guard-totp-digits">
          {(code ?? '-----').split('').map((ch, idx) => (
            <span key={idx} className="guard-totp-char">{ch}</span>
          ))}
        </span>
        <span className={`guard-totp-hint ${copied ? 'ok' : ''}`}>
          {copied ? (
            <>
              <Check size={13} />
              <span>{l('Скопировано', 'Copied')}</span>
            </>
          ) : (
            <>
              <Copy size={12.5} />
              <span>{l('Копировать', 'Copy')}</span>
            </>
          )}
        </span>
      </button>

      <div className="guard-totp-right">
        <div className={`guard-timer-gauge ${low ? 'low' : ''}`}>
          <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
            <circle cx="14" cy="14" r={radius} fill="none" stroke="rgba(255,255,255,0.09)" strokeWidth="2.2" />
            <circle
              cx="14"
              cy="14"
              r={radius}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              transform="rotate(-90 14 14)"
            />
          </svg>
          <span className="guard-timer-num">{code ? remainingSeconds : '—'}</span>
        </div>

        <Tooltip
          title={l('Синхронизация времени Steam', 'Steam server time sync')}
          description={
            timeSyncedAt
              ? l(
                  `Сдвиг: ${formattedOffset}. Нажмите, чтобы синхронизировать снова (QueryTime).`,
                  `Offset: ${formattedOffset}. Click to re-sync via QueryTime.`,
                )
              : l(
                  'Используются системные часы. Нажмите для синхронизации с серверами Steam.',
                  'Using system clock. Click to sync with Steam servers.',
                )
          }
          placement="bottom"
          align="right"
        >
          <button
            type="button"
            className={`guard-sync-chip ${Math.abs(timeOffsetSec) >= 5 ? 'skew' : ''}`}
            onClick={onSyncTime}
            disabled={syncingTime}
          >
            {syncingTime ? (
              <RefreshCw size={11.5} className="spin" />
            ) : (
              <Clock size={11.5} />
            )}
            <span className="mono">{formattedOffset}</span>
          </button>
        </Tooltip>

        <Tooltip
          title={l('Подтвердить QR-вход', 'Approve QR sign-in')}
          description={l(
            'Вставьте ссылку s.team/q/... или скриншот QR-кода (Ctrl+V).',
            'Paste an s.team/q/... link or QR screenshot (Ctrl+V).',
          )}
          placement="bottom"
          align="right"
        >
          <button
            type="button"
            className="btn btn-secondary guard-btn-sm guard-qr-trigger"
            onClick={onOpenQr}
          >
            <QrCode size={13.5} />
            <span>{l('QR-вход', 'QR login')}</span>
          </button>
        </Tooltip>
      </div>

      <span
        className={`guard-totp-progress ${low ? 'low' : ''}`}
        style={{ width: `${Math.round(pct * 100)}%` }}
      />
    </div>
  );
};

export const GuardHeroCard = ({
  entry,
  code,
  timeOffsetSec,
  timeSyncedAt,
  syncingTime,
  onSyncTime,
  onCopyCode,
  onCopyCs2Code,
  onOpenQr,
  onOpenConnectSession,
  onOpenPromote,
  onOpenFinalize,
  onLaunchSteam,
  launchDisabled,
}: GuardHeroCardProps) => {
  const { l } = useI18n();
  const steamId = entry.steamId ?? entry.pcSteamId;
  const cs2FriendCode = useMemo(() => encodeCs2FriendCode(steamId), [steamId]);

  const avatarStyle = guardAvatarStyleFor(entry.login || entry.label);
  const initials = guardInitialsFor(entry.label, entry.login);

  const caps = entry.capabilities;

  return (
    <div className="guard-hero-wrap">
      <div className="guard-hero-head">
        <div className="guard-hero-identity">
          <div className="guard-hero-avatar" style={avatarStyle} aria-hidden="true">
            {initials}
          </div>
          <div className="guard-hero-titles">
            <div className="guard-hero-title-row">
              <h2 className="guard-hero-name">{entry.label}</h2>
              <span className={`guard-badge ${caps.hasConfirmations ? 'ok' : ''}`}>
                {caps.hasConfirmations ? l('Полный maFile', 'Full maFile') : l('Только TOTP', 'TOTP only')}
              </span>
              {caps.hasMobileSession ? (
                <span className="guard-badge indigo">{l('Мобильная сессия', 'Mobile session')}</span>
              ) : entry.source === 'standalone' && entry.hasPcSession ? (
                <button
                  type="button"
                  className="guard-badge ok interactive"
                  onClick={onOpenConnectSession}
                  title={l(
                    'Используется локальная сессия Steam (local.vdf). Нажмите, чтобы подключить MobileApp для push и QR.',
                    'Using local Steam PC session (local.vdf). Click to connect MobileApp for push & QR.',
                  )}
                >
                  {l('ПК-сессия', 'PC session')}
                </button>
              ) : caps.hasWebSession ? (
                <button
                  type="button"
                  className="guard-badge interactive"
                  onClick={onOpenConnectSession}
                  title={l('Подключить MobileApp-сессию для push и QR', 'Connect MobileApp session for push & QR')}
                >
                  {l('Веб-сессия', 'Web session')}
                </button>
              ) : (
                <button
                  type="button"
                  className="guard-badge warn interactive"
                  onClick={onOpenConnectSession}
                >
                  {l('Нет сессии', 'No session')}
                </button>
              )}
            </div>
            <div className="guard-hero-sub">
              {entry.login && <span>{entry.login}</span>}
              {steamId && <span className="mono">{steamId}</span>}
              {entry.source === 'standalone' && (
                <span className="guard-hero-sub-tag">
                  {entry.onPc ? l('На ПК', 'On PC') : l('standalone', 'standalone')}
                </span>
              )}
              {cs2FriendCode && <Cs2FriendCodeButton code={cs2FriendCode} onCopy={onCopyCs2Code} />}
            </div>
          </div>
        </div>

        <div className="guard-hero-actions">
          {entry.source === 'standalone' ? (
            <>
              {onLaunchSteam && (
                <button
                  type="button"
                  className="btn btn-secondary guard-btn-sm"
                  onClick={(event) => onLaunchSteam(event.shiftKey)}
                  disabled={launchDisabled}
                >
                  <LogIn size={12.5} />
                  <span>{l('Войти', 'Sign in')}</span>
                </button>
              )}
              <button
                type="button"
                className={`btn ${onLaunchSteam ? 'btn-ghost' : 'btn-secondary'} guard-btn-sm`}
                onClick={onOpenPromote}
              >
                <KeyRound size={12.5} />
                <span>{onLaunchSteam ? l('В базу', 'Save') : l('Добавить вход', 'Add sign-in')}</span>
              </button>
            </>
          ) : (
            onLaunchSteam && (
              <button
                type="button"
                className="btn btn-secondary guard-btn-sm"
                onClick={(event) => onLaunchSteam(event.shiftKey)}
                disabled={launchDisabled}
              >
                <LogIn size={12.5} />
                <span>{l('Войти', 'Sign in')}</span>
              </button>
            )
          )}
        </div>
      </div>

      {caps.pendingFinalize && (
        <div className="guard-pending-banner">
          <AlertTriangle size={14} style={{ color: 'var(--amber)', flexShrink: 0 }} />
          <span>
            {l(
              'Привязка Steam Guard не завершена. R-код и секреты уже сохранены в хранилище — введите код активации из SMS или письма.',
              'Steam Guard enrollment is incomplete. Your R-code and secrets are safely saved — enter the SMS or email activation code.',
            )}
          </span>
          <button type="button" className="btn btn-primary guard-btn-sm" onClick={onOpenFinalize}>
            {l('Завершить', 'Finalize')}
          </button>
        </div>
      )}

      <GuardTotpCard
        key={entry.id}
        code={code}
        timeOffsetSec={timeOffsetSec}
        timeSyncedAt={timeSyncedAt}
        syncingTime={syncingTime}
        onSyncTime={onSyncTime}
        onCopyCode={onCopyCode}
        onOpenQr={onOpenQr}
      />
    </div>
  );
};
