import { sortByPinnedOrder } from '@shared/account-order';
import { matchesCs2FriendCode } from '@shared/cs2-friend-code';
import type { GuardEntryView } from '@shared/types';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Inbox,
  Monitor,
  Search,
  ShieldOff,
  X,
} from 'lucide-react';
import { type RefObject, useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import { AccountPinBadge } from '../AccountPinBadge';
import { isContextMenuShortcut } from '../ContextMenu';
import { guardAvatarStyleFor, guardInitialsFor } from './guardAvatar';
import { useGuardRemainingSeconds } from './useGuardRemainingSeconds';
import type { UnlinkedGuardAccount } from './unlinkedAccounts';

export type GuardSelection =
  | { kind: 'inbox' }
  | { kind: 'entry'; id: string }
  | { kind: 'unlinked'; accountId: string };

export type GuardPinTarget = GuardEntryView | UnlinkedGuardAccount;

interface GuardSidebarProps {
  entries: GuardEntryView[];
  unlinkedAccounts: UnlinkedGuardAccount[];
  selection: GuardSelection;
  onSelect: (next: GuardSelection) => void;
  codes: Record<string, string>;
  timeOffsetSec: number;
  pendingCounts: Record<string, number>;
  totalPendingCount: number;
  refreshingIds: ReadonlySet<string>;
  search: string;
  onSearchChange: (val: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  onCopyCode: (entry: GuardEntryView, code: string) => boolean;
  onPinMenu: (target: GuardPinTarget, x: number, y: number) => void;
}

const MiniRing = ({ offset }: { offset: number }) => {
  const remaining = useGuardRemainingSeconds(offset);
  const r = 5.5;
  const c = 2 * Math.PI * r;
  const progress = Math.max(0, Math.min(1, remaining / 30));
  const dashOffset = c * (1 - progress);
  const low = remaining <= 6;
  return (
    <svg className={`guard-mini-ring ${low ? 'low' : ''}`} width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <circle cx="7" cy="7" r={r} fill="none" stroke="rgba(255,255,255,0.1)" strokeWidth="1.6" />
      <circle
        cx="7"
        cy="7"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
};

export const GuardSidebar = ({
  entries,
  unlinkedAccounts,
  selection,
  onSelect,
  codes,
  timeOffsetSec,
  pendingCounts,
  totalPendingCount,
  refreshingIds,
  search,
  onSearchChange,
  searchRef,
  onCopyCode,
  onPinMenu,
}: GuardSidebarProps) => {
  const { l } = useI18n();
  const [unlinkedOpen, setUnlinkedOpen] = useState(entries.length === 0);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const q = search.trim().toLowerCase();

  const filteredEntries = useMemo(() => {
    return sortByPinnedOrder(entries.filter((e) => {
      if (!q) return true;
      const steamId = e.steamId ?? e.pcSteamId;
      return (
        e.label.toLowerCase().includes(q) ||
        e.login.toLowerCase().includes(q) ||
        e.note.toLowerCase().includes(q) ||
        (steamId?.includes(q) ?? false) ||
        matchesCs2FriendCode(steamId, search)
      );
    }));
  }, [entries, q, search]);

  const filteredUnlinked = useMemo(() => {
    return sortByPinnedOrder(unlinkedAccounts.filter(
      (a) => !q ||
        a.label.toLowerCase().includes(q) ||
        a.login.toLowerCase().includes(q) ||
        a.note.toLowerCase().includes(q) ||
        (a.steamId?.includes(q) ?? false) ||
        matchesCs2FriendCode(a.steamId, search),
    ));
  }, [unlinkedAccounts, q, search]);

  const triggerCopy = (e: React.MouseEvent, entry: GuardEntryView, code: string) => {
    e.stopPropagation();
    if (!onCopyCode(entry, code)) return;
    setCopiedId(entry.id);
    setTimeout(() => {
      setCopiedId((cur) => (cur === entry.id ? null : cur));
    }, 1200);
  };

  const openPointerMenu = (e: React.MouseEvent, target: GuardPinTarget) => {
    e.preventDefault();
    onPinMenu(target, e.clientX, e.clientY);
  };

  const openKeyboardMenu = (e: React.KeyboardEvent, target: GuardPinTarget): boolean => {
    if (!isContextMenuShortcut(e)) return false;
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    onPinMenu(target, rect.left + 12, rect.bottom);
    return true;
  };

  return (
    <aside className="guard-sidebar" aria-label={l('Список аутентификаторов', 'Authenticators list')}>
      <div className="guard-sidebar-search">
        <Search size={13.5} className="guard-search-icon" />
        <input
          ref={searchRef}
          type="text"
          className="guard-search-input"
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              if (search) onSearchChange('');
              else e.currentTarget.blur();
            }
          }}
          placeholder={l('Поиск Guard…', 'Search Guard…')}
          aria-label={l('Поиск аутентификатора', 'Search authenticators')}
        />
        {search && (
          <button
            type="button"
            className="guard-search-clear"
            onClick={() => onSearchChange('')}
            aria-label={l('Очистить поиск', 'Clear search')}
          >
            <X size={12} />
          </button>
        )}
      </div>

      {entries.length > 0 && (
        <div className="guard-sidebar-inbox">
          <button
            type="button"
            className={`guard-inbox-btn ${selection.kind === 'inbox' ? 'active' : ''}`}
            onClick={() => onSelect({ kind: 'inbox' })}
          >
            <span className="guard-inbox-icon">
              <Inbox size={14.5} />
            </span>
            <span className="guard-inbox-label">{l('Входящие', 'Inbox')}</span>
            {totalPendingCount > 0 && (
              <span className="guard-count-pill pending">{totalPendingCount}</span>
            )}
          </button>
        </div>
      )}

      <div className="guard-sidebar-scroll">
        {filteredEntries.length > 0 && (
          <div className="guard-list-group">
            {filteredEntries.map((entry) => {
              const active = selection.kind === 'entry' && selection.id === entry.id;
              const code = codes[entry.id];
              const pending = pendingCounts[entry.id] ?? 0;
              const isRefreshing = refreshingIds.has(entry.id);
              const isCopied = copiedId === entry.id;
              const avatarStyle = guardAvatarStyleFor(entry.login || entry.label);
              const initials = guardInitialsFor(entry.label, entry.login);

              const subtitle = entry.capabilities.pendingFinalize
                ? l('Не завершён', 'Pending setup')
                : entry.source === 'standalone'
                  ? entry.hasPcSession
                    ? l('На ПК · сессия', 'On PC · session')
                    : entry.onPc
                      ? l('На ПК', 'On PC')
                      : entry.capabilities.hasMobileSession
                        ? l('Мобильная сессия', 'Mobile session')
                        : l('только maFile', 'maFile only')
                  : entry.label !== entry.login
                    ? entry.login
                    : entry.capabilities.hasConfirmations
                      ? l('Полный', 'Full')
                      : 'TOTP';

              return (
                <div
                  key={entry.id}
                  role="button"
                  tabIndex={0}
                  className={`guard-list-item ${active ? 'active' : ''} ${entry.pinnedAt !== null ? 'is-pinned' : ''}`}
                  onClick={() => onSelect({ kind: 'entry', id: entry.id })}
                  onContextMenu={(e) => openPointerMenu(e, entry)}
                  onKeyDown={(e) => {
                    if (openKeyboardMenu(e, entry)) return;
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelect({ kind: 'entry', id: entry.id });
                    }
                  }}
                >
                  <div className="guard-item-avatar" style={avatarStyle} aria-hidden="true">
                    <span>{initials}</span>
                    {entry.capabilities.pendingFinalize ? (
                      <span className="guard-item-dot warn" />
                    ) : entry.capabilities.hasConfirmations ? (
                      <span className="guard-item-dot full" />
                    ) : null}
                  </div>

                  <div className="guard-item-info">
                    <div className="guard-item-top">
                      <span className="guard-item-name">{entry.label}</span>
                      {entry.pinnedAt !== null && <AccountPinBadge className="guard-pin-badge" />}
                      {pending > 0 && (
                        <span className="guard-count-pill pending compact">{pending}</span>
                      )}
                      {isRefreshing && pending === 0 && <span className="guard-item-pulse" />}
                    </div>
                    <div className="guard-item-sub">
                      {entry.capabilities.pendingFinalize && (
                        <AlertTriangle size={10.5} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                      )}
                      <span>{subtitle}</span>
                    </div>
                  </div>

                  {code && (
                    <button
                      type="button"
                      className={`guard-item-code ${isCopied ? 'copied' : ''}`}
                      onClick={(e) => triggerCopy(e, entry, code)}
                      title={l('Скопировать код', 'Copy code')}
                    >
                      {isCopied ? (
                        <Check size={12} style={{ color: 'var(--ok)' }} />
                      ) : (
                        <>
                          <span key={code} className="guard-item-code-text">{code}</span>
                          <MiniRing offset={timeOffsetSec} />
                        </>
                      )}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {q && filteredEntries.length === 0 && filteredUnlinked.length === 0 && (
          <div className="guard-sidebar-empty">
            {l('Ничего не найдено', 'Nothing found')}
          </div>
        )}

        {filteredUnlinked.length > 0 && (
          <div className="guard-unlinked-section">
            <button
              type="button"
              className="guard-unlinked-toggle"
              onClick={() => setUnlinkedOpen((v) => !v)}
              aria-expanded={unlinkedOpen || Boolean(q)}
            >
              {unlinkedOpen || q ? <ChevronDown size={12.5} /> : <ChevronRight size={12.5} />}
              <span>
                {l('Без Guard', 'Without Guard')} ({filteredUnlinked.length})
              </span>
            </button>

            {(unlinkedOpen || Boolean(q)) && (
              <div className="guard-list-group">
                {filteredUnlinked.map((acc) => {
                  const active =
                    selection.kind === 'unlinked' && selection.accountId === acc.id;
                  const avatarStyle = guardAvatarStyleFor(acc.login);
                  const initials = guardInitialsFor(acc.label, acc.login);
                  return (
                    <button
                      key={acc.id}
                      type="button"
                      className={`guard-list-item muted ${active ? 'active' : ''} ${acc.pinnedAt !== null ? 'is-pinned' : ''}`}
                      onClick={() => onSelect({ kind: 'unlinked', accountId: acc.id })}
                      onContextMenu={(e) => openPointerMenu(e, acc)}
                      onKeyDown={(e) => openKeyboardMenu(e, acc)}
                    >
                      <div className="guard-item-avatar" style={avatarStyle} aria-hidden="true">
                        <span>{initials}</span>
                      </div>
                      <div className="guard-item-info">
                        <div className="guard-item-top">
                          <span className="guard-item-name">{acc.label}</span>
                          {acc.pinnedAt !== null && <AccountPinBadge className="guard-pin-badge" />}
                        </div>
                        <div className="guard-item-sub">
                          {acc.source === 'pc' ? (
                            <Monitor size={10} style={{ flexShrink: 0 }} />
                          ) : (
                            <ShieldOff size={10} style={{ flexShrink: 0 }} />
                          )}
                          <span>
                            {acc.source === 'pc'
                              ? acc.label !== acc.login
                                ? `${acc.login} · ${l('ПК', 'PC')}`
                                : acc.hasSavedSession
                                  ? l('На ПК · сессия', 'On PC · session')
                                  : l('На ПК', 'On PC')
                              : acc.label !== acc.login
                                ? acc.login
                                : l('Нет maFile', 'No maFile')}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
};
