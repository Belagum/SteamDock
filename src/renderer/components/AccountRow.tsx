import type { LoginStep, SteamAccountView } from '@shared/types';
import {
  Bell,
  Check,
  Copy,
  KeyRound,
  Loader2,
  Lock,
  LogIn,
  Pencil,
  Shield,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { getLoginStepLabel, useI18n } from '../i18n';
import { avatarStyleFor, initialsFor } from './accountAvatar';
import { AccountPinBadge } from './AccountPinBadge';
import { BanBadge } from './BanBadge';
import { useGuardRemainingSeconds } from './guard/useGuardRemainingSeconds';
import { Tooltip } from './Tooltip';

const GuardCodePill = ({ code, offset, getCurrentGuardCode }: {
  code: string;
  offset: number;
  getCurrentGuardCode: () => string | null;
}) => {
  const { l } = useI18n();
  const [copiedGuard, setCopiedGuard] = useState(false);
  const guardRemainingSeconds = useGuardRemainingSeconds(offset);

  const copyGuard = () => {
    if (getCurrentGuardCode() !== code) return;
    void window.steamDock.copyText(code);
    setCopiedGuard(true);
    setTimeout(() => setCopiedGuard(false), 1400);
  };

  return (
    <Tooltip
      title={l('Код Steam Guard', 'Steam Guard code')}
      description={l(
        'Нажмите, чтобы скопировать текущий одноразовый код.',
        'Click to copy the current one-time code.',
      )}
      placement="top"
    >
      <button type="button" className={`guard-pill ${copiedGuard ? 'copied' : ''}`} onClick={copyGuard}>
        {copiedGuard ? (
          <>
            <Check size={12} style={{ color: 'var(--ok)' }} />
            <span className="guard-copied">{l('Скопировано', 'Copied')}</span>
          </>
        ) : (
          <>
            <Shield size={11.5} style={{ color: 'var(--text-muted)' }} />
            <span key={code} className="guard-code">{code}</span>
            <span className="guard-timer">{guardRemainingSeconds}s</span>
          </>
        )}
        <span
          className={`guard-bar ${guardRemainingSeconds <= 6 ? 'low' : ''}`}
          style={{ width: `${Math.round((guardRemainingSeconds / 30) * 100)}%` }}
        />
      </button>
    </Tooltip>
  );
};

interface AccountRowProps {
  account: SteamAccountView;
  index: number;
  isActiveSteamUser: boolean;
  isSelected: boolean;
  isDeleting: boolean;
  isChecking: boolean;
  guardCode: string | null;
  guardTimeOffsetSec: number;
  getCurrentGuardCode: () => string | null;
  pendingConfirmations: number;
  loginStep: LoginStep | null;
  anyBusy: boolean;
  onSelect: () => void;
  onLogin: (account: SteamAccountView) => void;
  onCancelLogin: () => void;
  onCheck: (account: SteamAccountView) => void;
  onOpenGuard: (account: SteamAccountView) => void;
  onEdit: (account: SteamAccountView) => void;
  onDelete: (account: SteamAccountView) => void;
  onCopyLogin: (login: string) => void;
  onContextMenu: (e: React.MouseEvent, account: SteamAccountView) => void;
}

export const AccountRow = ({
  account,
  index,
  isActiveSteamUser,
  isSelected,
  isDeleting,
  isChecking,
  guardCode,
  guardTimeOffsetSec,
  getCurrentGuardCode,
  pendingConfirmations,
  loginStep,
  anyBusy,
  onSelect,
  onLogin,
  onCancelLogin,
  onCheck,
  onOpenGuard,
  onEdit,
  onDelete,
  onCopyLogin,
  onContextMenu,
}: AccountRowProps) => {
  const { lang, l } = useI18n();

  const avatarStyle = useMemo(() => avatarStyleFor(account.login), [account.login]);
  const initials = useMemo(() => initialsFor(account.label, account.login), [account.label, account.login]);

  const isLoggingIn = loginStep !== null;
  const subParts: { key: string; node: React.ReactNode }[] = [];

  if (account.label !== account.login) {
    subParts.push({
      key: 'login',
      node: <span className="acc-login-text">{account.login}</span>,
    });
  }
  if (account.note) {
    subParts.push({
      key: 'note',
      node: <span className="acc-note">{account.note}</span>,
    });
  }
  if (subParts.length === 0 && account.steamId) {
    subParts.push({
      key: 'sid',
      node: <span className="acc-mono">{account.steamId}</span>,
    });
  }

  return (
    <div
      className={`account-row ${isActiveSteamUser ? 'is-active' : ''} ${
        isSelected ? 'is-selected' : ''
      } ${isLoggingIn ? 'is-logging-in' : ''} ${isDeleting ? 'is-deleting' : ''} ${account.pinnedAt !== null ? 'is-pinned' : ''}`}
      style={{ '--row-i': Math.min(index, 10) } as React.CSSProperties}
      onMouseEnter={onSelect}
      onFocus={onSelect}
      onContextMenu={(e) => {
        e.preventDefault();
        onSelect();
        onContextMenu(e, account);
      }}
    >
      <div className="acc-left">
        <div className="acc-avatar" style={avatarStyle} aria-hidden="true">
          <span>{initials}</span>
          {isActiveSteamUser && <span className="acc-online-dot" />}
        </div>

        <div className="acc-text">
          <div className="acc-title-line">
            <span className="acc-label">{account.label}</span>
            {account.pinnedAt !== null && <AccountPinBadge className="acc-pin-badge" />}
            {isActiveSteamUser && <span className="acc-active-pill">{l('Активен', 'Active')}</span>}
          </div>
          {subParts.length > 0 && (
            <div className="acc-sub">
              {subParts.map((part, idx) => (
                <span key={part.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  {idx > 0 && <span className="acc-sep" />}
                  {part.node}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="acc-right">
        <BanBadge
          check={account.lastCheck}
          checking={isChecking}
          onRecheck={() => onCheck(account)}
          disabled={anyBusy || isChecking}
        />

        {pendingConfirmations > 0 && (
          <Tooltip
            title={l('Ожидающие подтверждения', 'Pending confirmations')}
            description={l(
              'Нажмите, чтобы открыть подтверждения этого аккаунта в разделе Guard.',
              'Click to open this account’s confirmations in Guard.',
            )}
            placement="top"
          >
            <button
              type="button"
              className="guard-pending-chip"
              onClick={() => onOpenGuard(account)}
            >
              <Bell size={11} />
              <span>{pendingConfirmations}</span>
            </button>
          </Tooltip>
        )}

        {account.hasGuard && guardCode && (
          <GuardCodePill code={guardCode} offset={guardTimeOffsetSec} getCurrentGuardCode={getCurrentGuardCode} />
        )}

        <Tooltip
          title={
            account.authKind === 'token'
              ? l('Вход по токену', 'Token login')
              : l('Вход по паролю', 'Password login')
          }
          description={
            account.authKind === 'token'
              ? l(
                  'Использует готовый Refresh Token (JWT) — без пароля и кода Steam Guard.',
                  'Uses a Refresh Token (JWT) — no password or Steam Guard code required.',
                )
              : account.hasGuard
                ? l(
                    'Вход по логину и паролю с автоматической подстановкой Steam Guard.',
                    'Signs in with login and password using auto-filled Steam Guard.',
                  )
                : l(
                    'Вход по логину и паролю. При необходимости запросит код 2FA.',
                    'Signs in with login and password. Prompts for 2FA code if needed.',
                  )
          }
          placement="top"
        >
          <span className={`auth-badge ${account.authKind}`}>
            {account.authKind === 'token' ? <KeyRound size={11.5} /> : <Lock size={11.5} />}
            <span>
              {account.authKind === 'token' ? l('Токен', 'Token') : l('Пароль', 'Password')}
            </span>
          </span>
        </Tooltip>

        <div className="row-tools">
          <Tooltip
            title={l('Проверить баны CS2', 'Check CS2 bans')}
            description={l(
              'VAC Live, временные кулдауны CS2 с датой снятия, VAC/Game Ban именно в CS2 и мут.',
              'VAC Live, CS2 temporary cooldowns with expiry date, CS2 VAC/Game bans, and mute.',
            )}
            placement="top"
          >
            <button
              type="button"
              className="icon-btn"
              onClick={() => onCheck(account)}
              disabled={isChecking || isLoggingIn}
              aria-label={l(`Проверить ${account.label}`, `Check ${account.label}`)}
            >
              <ShieldCheck size={13.5} />
            </button>
          </Tooltip>
          <Tooltip title={l('Скопировать логин', 'Copy login')} placement="top">
            <button
              type="button"
              className="icon-btn"
              onClick={() => onCopyLogin(account.login)}
              aria-label={l(`Скопировать логин ${account.login}`, `Copy login ${account.login}`)}
            >
              <Copy size={13.5} />
            </button>
          </Tooltip>
          <Tooltip title={l('Редактировать', 'Edit')} placement="top">
            <button
              type="button"
              className="icon-btn"
              onClick={() => onEdit(account)}
              disabled={anyBusy}
              aria-label={l(`Редактировать ${account.label}`, `Edit ${account.label}`)}
            >
              <Pencil size={13.5} />
            </button>
          </Tooltip>
          <Tooltip title={l('Удалить аккаунт', 'Delete account')} placement="top">
            <button
              type="button"
              className="icon-btn danger"
              onClick={() => onDelete(account)}
              disabled={anyBusy}
              aria-label={l(`Удалить ${account.label}`, `Delete ${account.label}`)}
            >
              <Trash2 size={13.5} />
            </button>
          </Tooltip>
        </div>

        {isLoggingIn ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button type="button" className="login-btn busy" disabled>
              <Loader2 size={13.5} className="spin" />
              <span key={loginStep} className="step-label-anim">
                {getLoginStepLabel(loginStep, lang, 'vault')}
              </span>
            </button>
            <Tooltip title={l('Отменить вход', 'Cancel sign-in')} placement="top" align="right">
              <button
                type="button"
                className="icon-btn"
                disabled={loginStep === 'launching-steam' || loginStep === 'done'}
                onClick={onCancelLogin}
                aria-label={l('Отменить вход', 'Cancel sign-in')}
              >
                <X size={14} />
              </button>
            </Tooltip>
          </div>
        ) : (
          <button
            type="button"
            className="login-btn"
            disabled={anyBusy}
            onClick={() => onLogin(account)}
          >
            <LogIn size={13.5} className="login-arrow" />
            <span>{l('Войти', 'Sign in')}</span>
          </button>
        )}
      </div>
    </div>
  );
};
