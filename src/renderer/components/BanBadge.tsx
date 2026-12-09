import { describeCooldownReason, localizeCheckError } from '@shared/i18n';
import type { AccountCheckResult, AppLanguage } from '@shared/types';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  Loader2,
  ShieldAlert,
  VolumeX,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { Tooltip } from './Tooltip';

const APP_NAMES: Record<number, string> = {
  10: 'CS 1.6',
  240: 'CS: Source',
  440: 'TF2',
  550: 'L4D2',
  570: 'Dota 2',
  730: 'CS2',
  4000: "Garry's Mod",
  10190: 'CoD MW2',
  42710: 'CoD BO',
  202990: 'CoD BO2',
  218620: 'PAYDAY 2',
  221100: 'DayZ',
  252490: 'Rust',
  578080: 'PUBG',
};

const formatAppId = (id: number): string => APP_NAMES[id] ?? `AppID ${id}`;

/** True only if the account has an active CS2 ban/cooldown or an account lock (KT) preventing play. */
export const isCs2Banned = (check: AccountCheckResult | null): boolean => {
  if (!check) return false;
  if (check.cs2Banned) return true;
  if (check.gcVacCode > 0) return true;
  if (check.vacBanAppIds?.includes(730)) return true;
  return false;
};

export const isInvalidCheck = (check: AccountCheckResult | null): boolean => {
  if (!check) return false;
  return (
    check.status === 'invalid_session' ||
    check.status === 'token_expired' ||
    check.status === 'bad_credentials'
  );
};

export const hasActiveBanOrCooldown = (
  check: AccountCheckResult | null,
  nowMs = Date.now(),
): boolean => {
  if (!check || check.status !== 'ok') return false;
  if (isCs2Banned(check) || check.accountLocked) return true;
  if (check.cooldown && !check.cooldown.isCalibration && check.cooldown.expiresAt > nowMs) {
    return true;
  }
  return false;
};

export const isCompleteCs2Check = (check: AccountCheckResult | null): boolean =>
  Boolean(check?.status === 'ok' && check.gcOk && check.gcpdOk);

const pad2 = (n: number) => String(n).padStart(2, '0');

const formatShortDate = (ms: number, nowMs: number, lang: AppLanguage): string => {
  const d = new Date(ms);
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (sameDay) return lang === 'ru' ? `сегодня ${time}` : `today ${time}`;
  const date =
    lang === 'ru'
      ? `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}`
      : `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
  if (d.getFullYear() !== now.getFullYear()) {
    return lang === 'ru' ? `${date}.${d.getFullYear()}` : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  return `${date} ${time}`;
};

const formatFullDate = (ms: number, lang: AppLanguage): string => {
  const d = new Date(ms);
  if (lang === 'ru') {
    return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

const formatRemaining = (seconds: number, lang: AppLanguage): string => {
  const s = Math.max(0, Math.floor(seconds));
  const days = Math.floor(s / 86_400);
  const hours = Math.floor((s % 86_400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const [dU, hU, mU] = lang === 'ru' ? ['д', 'ч', 'м'] : ['d', 'h', 'm'];
  if (days > 0) return hours > 0 ? `${days}${dU} ${hours}${hU}` : `${days}${dU}`;
  if (hours > 0) return mins > 0 ? `${hours}${hU} ${mins}${mU}` : `${hours}${hU}`;
  if (mins > 0) return `${mins}${mU}`;
  return `<1${mU}`;
};

const formatCheckedAgo = (checkedAt: number, nowMs: number, lang: AppLanguage): string => {
  const ru = lang === 'ru';
  const diffSec = Math.max(0, Math.floor((nowMs - checkedAt) / 1000));
  if (diffSec < 60) return ru ? 'только что' : 'just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return ru ? `${mins} мин. назад` : `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return ru ? `${hours} ч. назад` : `${hours}h ago`;
  return formatFullDate(checkedAt, lang);
};

interface BanBadgeProps {
  check: AccountCheckResult | null;
  checking: boolean;
  phase?: string;
  onRecheck: () => void;
  disabled?: boolean;
}

export const BanBadge = ({ check, checking, phase, onRecheck, disabled }: BanBadgeProps) => {
  const { lang, l } = useI18n();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const hasTimer = Boolean(
      (check?.cooldown && check.cooldown.expiresAt > Date.now()) ||
        (check?.tradeBanExpiresAt && check.tradeBanExpiresAt > Date.now()) ||
        check?.checkedAt,
    );
    if (!hasTimer) return;
    const id = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [check?.cooldown?.expiresAt, check?.tradeBanExpiresAt, check?.checkedAt]);

  if (checking) {
    return (
      <span className="ban-badge checking" aria-live="polite">
        <Loader2 size={11.5} className="spin" />
        <span>{phase || l('Проверка…', 'Checking…')}</span>
      </span>
    );
  }

  if (!check) return null;

  if (check.status !== 'ok') {
    const localizedError = localizeCheckError(lang, check.error);
    const clientTokenError = l('Для проверки нужен токен клиента Steam', 'Checking requires a Steam Client refresh token');
    const needsClientToken = localizedError === clientTokenError;
    const shortMap: Record<AccountCheckResult['status'], string> = {
      ok: '',
      token_expired: l('Невалид', 'Invalid'),
      invalid_session: l('Невалид', 'Invalid'),
      needs_guard: needsClientToken ? l('Нужен токен клиента', 'Client token needed') : l('Нужен 2FA', '2FA needed'),
      bad_credentials: l('Невалид', 'Invalid'),
      rate_limited: l('Лимит Steam', 'Rate limit'),
      error: l('Ошибка', 'Error'),
    };
    const titleMap: Record<AccountCheckResult['status'], string> = {
      ok: '',
      token_expired: l('Токен истёк или отозван', 'Token expired or revoked'),
      invalid_session: l('Невалидная сессия Steam', 'Invalid Steam session'),
      needs_guard: needsClientToken ? clientTokenError : l('Нужен код 2FA', '2FA code required'),
      bad_credentials: l('Неверный логин или пароль', 'Invalid login or password'),
      rate_limited: l('Лимит запросов Steam', 'Steam rate limit'),
      error: l('Ошибка проверки', 'Check failed'),
    };
    const isInvalid = isInvalidCheck(check);
    const profileNotes: string[] = [];
    if (check.vacBanned) {
      profileNotes.push(
        l(
          'в профиле есть VAC (игра не определена без GC)',
          'profile shows VAC (game unknown without GC)',
        ),
      );
    }
    if (check.gameBanned) {
      profileNotes.push(
        l(
          'в профиле есть Game Ban (игра не определена без GC)',
          'profile shows Game Ban (game unknown without GC)',
        ),
      );
    }

    return (
      <Tooltip
        title={titleMap[check.status]}
        description={
          <div className="tooltip-rows">
            <span>
              {localizedError ??
                l('Не удалось подключиться к Steam', 'Failed to connect to Steam')}
            </span>
            {profileNotes.length > 0 && (
              <span className="tooltip-sub">{profileNotes.join('; ')}</span>
            )}
            <span className="tooltip-meta">
              {l('Проверено', 'Checked')} {formatCheckedAgo(check.checkedAt, nowMs, lang)} ·{' '}
              {l('клик — повторить', 'click to retry')}
            </span>
          </div>
        }
        placement="top"
        align="right"
      >
        <button
          type="button"
          className={`ban-badge ${isInvalid ? 'invalid' : 'warn'}`}
          onClick={onRecheck}
          disabled={disabled}
        >
          <AlertTriangle size={11.5} />
          <span>{shortMap[check.status]}</span>
        </button>
      </Tooltip>
    );
  }

  const cs2Ban = isCs2Banned(check);
  const cs2Vac = check.vacBanAppIds?.includes(730) || check.gcVacCode === 1;
  const cs2GameBan = cs2Ban && !cs2Vac;

  const otherVacIds = (check.vacBanAppIds ?? []).filter((id) => id !== 730);
  const hasOtherVac = !cs2Vac && (otherVacIds.length > 0 || (check.vacBanned && check.gcOk));
  const hasOtherGameBan = !cs2Ban && check.gameBanned && check.gcOk;
  const hasUnverifiedProfileBan = !check.gcOk && !cs2Ban && (check.vacBanned || check.gameBanned) && otherVacIds.length === 0;

  const activeCooldown =
    check.cooldown && check.cooldown.expiresAt > nowMs ? check.cooldown : null;
  const expiredCooldown =
    check.cooldown && check.cooldown.expiresAt <= nowMs ? check.cooldown : null;
  const activeTradeBan =
    check.tradeBanExpiresAt && check.tradeBanExpiresAt > nowMs ? check.tradeBanExpiresAt : null;

  const resolveReasonLabel = (cd: NonNullable<AccountCheckResult['cooldown']>): string =>
    describeCooldownReason(lang, cd.reasonCode, cd.cheatingPenaltyLevel).label;

  // Build CS2-focused tooltip details
  const detailLines: React.ReactNode[] = [];

  if (activeCooldown) {
    const remSec = Math.ceil((activeCooldown.expiresAt - nowMs) / 1000);
    const reasonLabel = resolveReasonLabel(activeCooldown);
    detailLines.push(
      <div key="cd-reason" className="tooltip-kv">
        <span>{l('Причина', 'Reason')}</span>
        <strong style={{ color: activeCooldown.isVacLive ? 'var(--danger)' : 'var(--amber)' }}>
          {reasonLabel}
        </strong>
      </div>,
      <div key="cd-until" className="tooltip-kv">
        <span>{l('Снимется', 'Expires')}</span>
        <strong className="mono">{formatFullDate(activeCooldown.expiresAt, lang)}</strong>
      </div>,
      <div key="cd-rem" className="tooltip-kv">
        <span>{l('Осталось', 'Remaining')}</span>
        <strong className="mono">{formatRemaining(remSec, lang)}</strong>
      </div>,
    );
    const metaTags: string[] = [];
    if (activeCooldown.reasonCode !== null) {
      metaTags.push(l(`код #${activeCooldown.reasonCode}`, `code #${activeCooldown.reasonCode}`));
    }
    if (activeCooldown.cooldownLevel > 0) {
      metaTags.push(l(`ур. ${activeCooldown.cooldownLevel}`, `lvl ${activeCooldown.cooldownLevel}`));
    }
    if (activeCooldown.sources.length > 0) {
      const srcNames = activeCooldown.sources.map((s) => (s === 'gcpd' ? 'GCPD' : 'CS2 GC'));
      metaTags.push([...new Set(srcNames)].join(' + '));
    }
    if (metaTags.length > 0) {
      detailLines.push(
        <span key="cd-meta" className="tooltip-meta">
          {metaTags.join(' · ')}
        </span>,
      );
    }
  } else if (expiredCooldown) {
    const reasonLabel = resolveReasonLabel(expiredCooldown);
    detailLines.push(
      <span key="cd-exp" style={{ color: 'var(--ok)' }}>
        {l(
          `Прошлая блокировка CS2 (${reasonLabel}) истекла ${formatShortDate(expiredCooldown.expiresAt, nowMs, lang)}.`,
          `Previous CS2 cooldown (${reasonLabel}) expired ${formatShortDate(expiredCooldown.expiresAt, nowMs, lang)}.`,
        )}
      </span>,
    );
  }

  if (cs2Ban) {
    detailLines.push(
      <div key="cs2-perm" className="tooltip-kv">
        <span>CS2</span>
        <strong style={{ color: 'var(--danger)' }}>
          {cs2Vac
            ? l('Перманентный VAC', 'Permanent VAC ban')
            : l('Игровая блокировка (Game Ban)', 'Permanent Game Ban')}
        </strong>
      </div>,
    );
  }

  if (check.accountLocked) {
    detailLines.push(
      <div key="kt" className="tooltip-kv">
        <span>Steam</span>
        <strong style={{ color: 'var(--danger)' }}>
          {l('Красная табличка (КТ)', 'Account locked')}
        </strong>
      </div>,
    );
  }

  if (check.communicationCooldown) {
    detailLines.push(
      <div key="comm" className="tooltip-kv">
        <span>{l('Чат / голос CS2', 'CS2 chat / voice')}</span>
        <strong style={{ color: 'var(--amber)' }}>{l('Глобальный мут', 'Global mute')}</strong>
      </div>,
    );
  }

  if (activeTradeBan) {
    detailLines.push(
      <div key="tb-exp" className="tooltip-kv">
        <span>{l('Трейд-бан CS2 до', 'CS2 trade ban until')}</span>
        <strong className="mono" style={{ color: 'var(--amber)' }}>
          {formatFullDate(activeTradeBan, lang)}
        </strong>
      </div>,
    );
  }

  if (detailLines.length === 0) {
    detailLines.push(
      <span key="ok-msg">
        {check.gcOk || check.gcpdOk
          ? hasUnverifiedProfileBan
            ? l(
                'В GCPD кулдауна нет, но CS2 GC не ответил — повторите проверку, чтобы проверить бан из профиля.',
                'No cooldown in GCPD, but CS2 GC did not respond — retry to verify profile ban.',
              )
            : l(
                'В CS2 нет активных VAC Live, временных и постоянных блокировок.',
                'No active VAC Live, temporary cooldowns, or permanent bans in CS2.',
              )
          : l(
              'CS2 GC и GCPD не ответили — нажмите, чтобы повторить проверку.',
              'CS2 GC and GCPD did not respond — click to retry.',
            )}
      </span>,
    );
  }

  // Informational note if account has a ban in a DIFFERENT game (not CS2)
  const otherNotes: string[] = [];
  if (hasOtherVac) {
    otherNotes.push(
      otherVacIds.length > 0
        ? l(
            `VAC в др. игре: ${otherVacIds.map(formatAppId).join(', ')}`,
            `VAC in other game: ${otherVacIds.map(formatAppId).join(', ')}`,
          )
        : l('VAC в другой игре (не CS2)', 'VAC in another game (not CS2)'),
    );
  }
  if (hasOtherGameBan) {
    otherNotes.push(l('Game Ban в другой игре (в CS2 чисто)', 'Game Ban in another game (CS2 clean)'));
  }
  if (check.communityBanned && !check.accountLocked) {
    otherNotes.push(l('Бан сообщества Steam', 'Steam community ban'));
  }
  if (check.tradeBanState && !activeTradeBan) {
    otherNotes.push(l(`Трейд-статус: ${check.tradeBanState}`, `Trade status: ${check.tradeBanState}`));
  }

  const csMeta: string[] = [];
  if (check.nickname) csMeta.push(check.nickname);
  if (check.prime === true) csMeta.push('Prime');
  else if (check.prime === false) csMeta.push(l('Без Prime', 'No Prime'));
  if (check.cs2Level !== null && check.cs2Level > 0) {
    csMeta.push(l(`ур. ${check.cs2Level}`, `lvl ${check.cs2Level}`));
  }
  if (check.limited === true) csMeta.push(l('Лимит $5', 'Limited $5'));

  const sourceList: string[] = [];
  if (check.gcOk) sourceList.push('GC');
  if (check.gcpdOk) sourceList.push('GCPD');

  const tooltipBody = (
    <div className="tooltip-rows">
      {detailLines}
      {otherNotes.length > 0 && (
        <span className="tooltip-sub" style={{ color: 'var(--text-muted)' }}>
          {l('Не CS2', 'Non-CS2')}: {otherNotes.join(' · ')}
        </span>
      )}
      {csMeta.length > 0 && <span className="tooltip-sub">{csMeta.join(' · ')}</span>}
      <span className="tooltip-meta">
        {l('Проверено', 'Checked')} {formatCheckedAgo(check.checkedAt, nowMs, lang)}
        {sourceList.length > 0 ? ` (${sourceList.join('+')})` : ''} ·{' '}
        {l('клик — обновить', 'click to refresh')}
      </span>
    </div>
  );

  // Single minimalist CS2-only badge
  let variant = 'clean';
  let title = l('CS2: чист', 'CS2: clean');
  let text = l('Чист', 'Clean');
  let Icon = CheckCircle2;

  if (activeCooldown && activeCooldown.isVacLive) {
    const remSec = Math.ceil((activeCooldown.expiresAt - nowMs) / 1000);
    variant = 'vaclive';
    title = resolveReasonLabel(activeCooldown);
    text = l(
      `VAC Live · ${formatRemaining(remSec, lang)} (до ${formatShortDate(activeCooldown.expiresAt, nowMs, lang)})`,
      `VAC Live · ${formatRemaining(remSec, lang)} (until ${formatShortDate(activeCooldown.expiresAt, nowMs, lang)})`,
    );
    Icon = ShieldAlert;
  } else if (cs2Ban) {
    variant = 'perm';
    title = cs2GameBan ? l('Game Ban в CS2', 'CS2 Game Ban') : l('VAC бан в CS2', 'CS2 VAC ban');
    text = cs2GameBan ? 'Game Ban CS2' : 'VAC CS2';
    Icon = Ban;
  } else if (activeCooldown && !activeCooldown.isCalibration) {
    const remSec = Math.ceil((activeCooldown.expiresAt - nowMs) / 1000);
    variant = 'cooldown';
    title = resolveReasonLabel(activeCooldown);
    text = l(
      `Бан CS2 · ${formatRemaining(remSec, lang)} (до ${formatShortDate(activeCooldown.expiresAt, nowMs, lang)})`,
      `Cooldown · ${formatRemaining(remSec, lang)} (until ${formatShortDate(activeCooldown.expiresAt, nowMs, lang)})`,
    );
    Icon = Clock;
  } else if (check.accountLocked) {
    variant = 'perm';
    title = l('Красная табличка (КТ)', 'Account locked');
    text = l('КТ', 'Locked');
    Icon = Ban;
  } else if (activeCooldown?.isCalibration) {
    const remSec = Math.ceil((activeCooldown.expiresAt - nowMs) / 1000);
    variant = 'calibration';
    title = l('Калибровка CS2', 'CS2 calibration');
    text = l(
      `Калибровка · ${formatRemaining(remSec, lang)}`,
      `Calibration · ${formatRemaining(remSec, lang)}`,
    );
    Icon = Clock;
  } else if (check.communicationCooldown) {
    variant = 'cooldown';
    title = l('Глобальный мут CS2', 'CS2 global mute');
    text = l('Мут CS2', 'CS2 mute');
    Icon = VolumeX;
  } else if (activeTradeBan) {
    variant = 'cooldown';
    title = l('Временный трейд-бан CS2', 'Temporary CS2 trade ban');
    text = l(
      `Трейд CS2 до ${formatShortDate(activeTradeBan, nowMs, lang)}`,
      `Trade ban until ${formatShortDate(activeTradeBan, nowMs, lang)}`,
    );
    Icon = Clock;
  } else if (!isCompleteCs2Check(check)) {
    variant = 'warn';
    title = l('Получены не все данные CS2', 'Some CS2 data is missing');
    text = l('Неполная проверка', 'Incomplete check');
    Icon = AlertTriangle;
  } else if (hasUnverifiedProfileBan) {
    variant = 'warn';
    title = l('Нужен ответ CS2 GC', 'CS2 GC response needed');
    text = l('Проверить ещё раз', 'Retry check');
    Icon = AlertTriangle;
  }

  return (
    <Tooltip title={title} description={tooltipBody} placement="top" align="right">
      <button
        type="button"
        className={`ban-badge ${variant}`}
        onClick={onRecheck}
        disabled={disabled}
      >
        <Icon size={11.5} />
        <span>{text}</span>
      </button>
    </Tooltip>
  );
};
