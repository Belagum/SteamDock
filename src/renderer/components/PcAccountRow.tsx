import type { AppLanguage, LoginStep, PcSteamAccountView } from '@shared/types';
import {
  Check,
  Copy,
  KeyRound,
  Loader2,
  LogIn,
  MonitorCheck,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useMemo } from 'react';
import { getLoginStepLabel, useI18n } from '../i18n';
import { AccountPinBadge } from './AccountPinBadge';
import { BanBadge } from './BanBadge';
import { Tooltip } from './Tooltip';

const AVATAR_TONES = [
  { bg: 'rgba(129, 140, 248, 0.14)', fg: '#c7d2fe' },
  { bg: 'rgba(56, 189, 248, 0.13)', fg: '#bae6fd' },
  { bg: 'rgba(52, 211, 153, 0.13)', fg: '#a7f3d0' },
  { bg: 'rgba(251, 191, 36, 0.12)', fg: '#fde68a' },
  { bg: 'rgba(244, 114, 182, 0.13)', fg: '#fbcfe8' },
  { bg: 'rgba(161, 161, 170, 0.14)', fg: '#e4e4e7' },
] as const;

const avatarStyleFor = (seed: string) => {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const tone = AVATAR_TONES[hash % AVATAR_TONES.length]!;
  return { background: tone.bg, color: tone.fg };
};

const initialsFor = (persona: string, login: string): string => {
  const clean = (persona || login).replace(/[^a-zA-Zа-яА-ЯёЁ0-9\s_-]/g, '').trim();
  if (!clean) return 'ST';
  const words = clean.split(/[\s_-]+/).filter(Boolean);
  if (words.length >= 2) return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase();
};

const formatLastUsed = (ms: number | null, lang: AppLanguage): string | null => {
  if (!ms) return null;
  const ru = lang === 'ru';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 3600) {
    const mins = Math.max(1, Math.floor(diffSec / 60));
    return ru ? `${mins}м назад` : `${mins}m ago`;
  }
  const hours = Math.floor(diffSec / 3600);
  if (hours < 24) return ru ? `${hours}ч назад` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 14) return ru ? `${days}д назад` : `${days}d ago`;
  const d = new Date(ms);
  return ru
    ? `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

interface PcAccountRowProps {
  account: PcSteamAccountView;
  index: number;
  isActiveSteamUser: boolean;
  isSelected: boolean;
  isDeleting: boolean;
  isChecking: boolean;
  checkPhase?: string;
  showCancelCheck?: boolean;
  loginStep: LoginStep | null;
  anyBusy: boolean;
  onSelect: () => void;
  onLogin: (account: PcSteamAccountView) => void;
  onCancelLogin: () => void;
  onCheck: (account: PcSteamAccountView) => void;
  onCancelCheck?: () => void;
  onLinkToken: (account: PcSteamAccountView) => void;
  onDelete: (account: PcSteamAccountView) => void;
  onCopyLogin: (login: string) => void;
  onContextMenu: (e: React.MouseEvent, account: PcSteamAccountView) => void;
}

export const PcAccountRow = ({
  account,
  index,
  isActiveSteamUser,
  isSelected,
  isDeleting,
  isChecking,
  checkPhase,
  showCancelCheck,
  loginStep,
  anyBusy,
  onSelect,
  onLogin,
  onCancelLogin,
  onCheck,
  onCancelCheck,
  onLinkToken,
  onDelete,
  onCopyLogin,
  onContextMenu,
}: PcAccountRowProps) => {
  const { lang, l } = useI18n();
  const avatarStyle = useMemo(() => avatarStyleFor(account.login), [account.login]);
  const initials = useMemo(
    () => initialsFor(account.personaName, account.login),
    [account.personaName, account.login],
  );
  const lastUsed = useMemo(() => formatLastUsed(account.lastUsedAt, lang), [account.lastUsedAt, lang]);

  const isLoggingIn = loginStep !== null;
  const title = account.personaName || account.login;
  const subParts: { key: string; node: React.ReactNode }[] = [];

  if (title.toLowerCase() !== account.login.toLowerCase()) {
    subParts.push({
      key: 'login',
      node: <span className="acc-login-text">{account.login}</span>,
    });
  }
  subParts.push({
    key: 'sid',
    node: <span className="acc-mono">{account.steamId}</span>,
  });
  if (lastUsed) {
    subParts.push({
      key: 'used',
      node: <span className="acc-note">{lastUsed}</span>,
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
            <span className="acc-label">{title}</span>
            {account.pinnedAt !== null && <AccountPinBadge className="acc-pin-badge" />}
            {isActiveSteamUser && <span className="acc-active-pill">{l('Активен', 'Active')}</span>}
          </div>
          <div className="acc-sub">
            {subParts.map((part, idx) => (
              <span
                key={part.key}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}
              >
                {idx > 0 && <span className="acc-sep" />}
                {part.node}
              </span>
            ))}
          </div>
        </div>
      </div>

      <div className="acc-right">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
          <BanBadge
            check={account.lastCheck}
            checking={isChecking}
            phase={checkPhase}
            onRecheck={() => onCheck(account)}
            disabled={anyBusy || isChecking}
          />
          {isChecking && showCancelCheck && onCancelCheck && (
            <Tooltip title={l('Остановить проверку', 'Stop check')} placement="top" align="right">
              <button
                type="button"
                className="icon-btn"
                style={{ width: 22, height: 22 }}
                onClick={onCancelCheck}
                aria-label={l('Остановить проверку', 'Stop check')}
              >
                <X size={12} />
              </button>
            </Tooltip>
          )}
        </div>

        {account.vaultAccountId ? (
          <Tooltip
            title={l('Привязан токен / пароль', 'Linked in vault')}
            description={l(
              'Этот аккаунт есть во вкладке «Токены» — доступна полная проверка CS2 VAC Live и временных банов.',
              'This account is saved in the Tokens tab for full CS2 VAC Live and cooldown checks.',
            )}
            placement="top"
          >
            <span className="auth-badge token">
              <Check size={11.5} />
              <span>{l('В базе', 'Saved')}</span>
            </span>
          </Tooltip>
        ) : account.hasSavedSession ? (
          <Tooltip
            title={l('Сохранённая сессия Steam', 'Saved Steam session')}
            description={l(
              'На этом ПК сохранена сессия клиента Steam — переключение без ввода пароля.',
              'Cached Steam client session on this PC — switch without entering a password.',
            )}
            placement="top"
          >
            <span className="auth-badge">
              <MonitorCheck size={11.5} />
              <span>{l('Сессия', 'Session')}</span>
            </span>
          </Tooltip>
        ) : (
          <Tooltip
            title={l('Нет сохранённой сессии', 'No saved session')}
            description={l(
              'В локальном кэше Steam нет активной сессии. При нажатии «Войти» откроется окно авторизации Steam.',
              'No cached session in Steam local.vdf. Clicking Sign in will open Steam login prompt.',
            )}
            placement="top"
          >
            <span className="auth-badge muted">
              <span>{l('Без сессии', 'No session')}</span>
            </span>
          </Tooltip>
        )}

        <div className="row-tools">
          <Tooltip
            title={l('Проверить CS2 баны', 'Check CS2 bans')}
            description={
              account.vaultAccountId
                ? l(
                    'Полная фоновая проверка по токену из базы: VAC Live, временные баны CS2 с датой снятия, VAC/Game Ban CS2.',
                    'Background check using the saved vault token: VAC Live, CS2 cooldowns with expiry date, CS2 VAC/Game bans.',
                  )
                : !account.hasSavedSession
                  ? l(
                      'Сохранённой сессии нет — пометит как «Невалид» и проверит публичный профиль.',
                      'No saved session — marks as Invalid and checks public profile.',
                    )
                  : l(
                      'Полная фоновая проверка по токену из local.vdf (без запуска и переключения Steam): VAC Live, временные баны CS2 и GCPD.',
                      'Background check using the token from local.vdf (no Steam launch or switch): VAC Live, CS2 cooldowns, and GCPD.',
                    )
            }
            placement="top"
          >
            <button
              type="button"
              className="icon-btn"
              onClick={() => onCheck(account)}
              disabled={isChecking || isLoggingIn}
              aria-label={l(`Проверить ${account.login}`, `Check ${account.login}`)}
            >
              <ShieldCheck size={13.5} />
            </button>
          </Tooltip>

          {!account.vaultAccountId && (
            <Tooltip
              title={l('Добавить токен в базу', 'Add to vault')}
              description={l(
                'Привязать токен или пароль к этому аккаунту во вкладке «Токены».',
                'Link a refresh token or password for this account in the Tokens tab.',
              )}
              placement="top"
            >
              <button
                type="button"
                className="icon-btn"
                onClick={() => onLinkToken(account)}
                disabled={anyBusy}
                aria-label={l(`Добавить токен для ${account.login}`, `Add token for ${account.login}`)}
              >
                <KeyRound size={13.5} />
              </button>
            </Tooltip>
          )}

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

          <Tooltip
            title={l('Удалить из Steam на ПК', 'Remove from Steam on PC')}
            description={l(
              'Уберёт аккаунт из списка входа Steam и сотрёт его локальную сессию. Конфиги игр (userdata) сохранятся.',
              'Removes account from Steam login list and clears its cached session. Game configs (userdata) are preserved.',
            )}
            placement="top"
          >
            <button
              type="button"
              className="icon-btn danger"
              onClick={() => onDelete(account)}
              disabled={anyBusy}
              aria-label={l(`Удалить ${account.login} с ПК`, `Remove ${account.login} from PC`)}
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
                {getLoginStepLabel(loginStep, lang, 'pc')}
              </span>
            </button>
            <Tooltip title={l('Отменить', 'Cancel')} placement="top" align="right">
              <button
                type="button"
                className="icon-btn"
                disabled={loginStep === 'launching-steam' || loginStep === 'done'}
                onClick={onCancelLogin}
                aria-label={l('Отменить', 'Cancel')}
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
