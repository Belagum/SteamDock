import type { AppMode } from '@shared/types';
import { Loader2, Minus, Plus, RefreshCw, Settings, ShieldCheck, Square, Upload, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { Tooltip } from './Tooltip';

interface TitleBarProps {
  inert: boolean;
  mode: AppMode;
  showCheckAll: boolean;
  bulkCheck: { scope: AppMode; completed: number; total: number } | null;
  checkDisabled: boolean;
  onCheckAll: () => void;
  onCancelCheck: () => void;
  guardRefresh: { completed: number; total: number } | null;
  showGuardRefresh: boolean;
  onGuardRefreshAll: () => void;
  onCancelGuardRefresh: () => void;
  onImportGuard: () => void;
  onAdd: () => void;
  onOpenSettings: () => void;
}

export const TitleBar = ({
  inert,
  mode,
  showCheckAll,
  bulkCheck,
  checkDisabled,
  onCheckAll,
  onCancelCheck,
  guardRefresh,
  showGuardRefresh,
  onGuardRefreshAll,
  onCancelGuardRefresh,
  onImportGuard,
  onAdd,
  onOpenSettings,
}: TitleBarProps) => {
  const { l } = useI18n();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    void window.steamDock.window.isMaximized().then(setMaximized);
    return window.steamDock.window.onMaximizedChanged(setMaximized);
  }, []);

  return (
    <header className="titlebar" inert={inert}>
      <div className="brand">
        <div className="brand-mark" aria-hidden="true">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.55" />
            <circle cx="8" cy="8" r="2" fill="currentColor" />
            <path d="M2.6 11.4L6.3 9.2" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
          </svg>
        </div>
        <span className="brand-name">SteamDock</span>
      </div>

      <div className="titlebar-spacer" />

      <div className="titlebar-actions">
        {mode === 'guard' ? (
          <>
            {showGuardRefresh &&
              (guardRefresh ? (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                  <button type="button" className="btn btn-checking" disabled>
                    <Loader2 size={13} className="spin" />
                    <span>
                      {l('Обновление', 'Refreshing')} {guardRefresh.completed}/{guardRefresh.total}
                    </span>
                  </button>
                  <Tooltip title={l('Остановить обновление', 'Stop refresh')} placement="bottom" align="right">
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={onCancelGuardRefresh}
                      aria-label={l('Остановить обновление', 'Stop refresh')}
                    >
                      <X size={13.5} />
                    </button>
                  </Tooltip>
                </div>
              ) : (
                <Tooltip
                  title={l('Обновить все подтверждения', 'Refresh all confirmations')}
                  description={l(
                    'Загружает ожидающие трейды, лоты маркета и запросы входа для всех готовых аутентификаторов.',
                    'Loads pending trades, market listings, and login requests across all ready authenticators.',
                  )}
                  placement="bottom"
                  align="right"
                >
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={onGuardRefreshAll}
                  >
                    <RefreshCw size={13.5} />
                    <span>{l('Обновить все', 'Refresh all')}</span>
                  </button>
                </Tooltip>
              ))}

            <Tooltip
              title={l('Импортировать .maFile', 'Import .maFile')}
              shortcut="Ctrl N"
              placement="bottom"
              align="right"
            >
              <button type="button" className="btn btn-primary" onClick={onImportGuard}>
                <Upload size={13.5} strokeWidth={2.2} />
                <span>{l('Импорт', 'Import')}</span>
              </button>
            </Tooltip>
          </>
        ) : (
          <>
            {showCheckAll &&
              (bulkCheck ? (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                  <button type="button" className="btn btn-checking" disabled>
                    <Loader2 size={13} className="spin" />
                    <span>
                      {l('Проверка', 'Checking')} {bulkCheck.completed}/{bulkCheck.total}
                    </span>
                  </button>
                  <Tooltip title={l('Остановить проверку', 'Stop check')} placement="bottom" align="right">
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={onCancelCheck}
                      aria-label={l('Остановить проверку', 'Stop check')}
                    >
                      <X size={13.5} />
                    </button>
                  </Tooltip>
                </div>
              ) : (
                <Tooltip
                  title={
                    mode === 'vault'
                      ? l('Проверить все токены (CS2)', 'Check all tokens (CS2)')
                      : l('Проверить все аккаунты на ПК', 'Check all PC accounts')
                  }
                  description={
                    mode === 'vault'
                      ? l(
                          'Проверяет именно CS2 через Game Coordinator и GCPD: VAC Live, временные баны с датой снятия, VAC/Game Ban CS2 и мут.',
                          'Queries CS2 Game Coordinator and GCPD: VAC Live, temporary cooldowns with expiry date, CS2 VAC/Game bans, and mute.',
                        )
                      : l(
                          'Полная фоновая проверка CS2 (GC + GCPD: VAC Live, временные баны, мут) для всех аккаунтов на ПК по токенам из базы и local.vdf без запуска и переключения Steam.',
                          'Background CS2 check (GC + GCPD: VAC Live, cooldowns, mute) for all PC accounts using vault and local.vdf tokens without launching or switching Steam.',
                        )
                  }
                  placement="bottom"
                  align="right"
                >
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={onCheckAll}
                    disabled={checkDisabled}
                  >
                    <ShieldCheck size={14} />
                    <span>{l('Проверить все', 'Check all')}</span>
                  </button>
                </Tooltip>
              ))}

            <Tooltip
              title={l('Добавить аккаунт', 'Add account')}
              shortcut="Ctrl N"
              placement="bottom"
              align="right"
            >
              <button type="button" className="btn btn-primary" onClick={onAdd}>
                <Plus size={14} strokeWidth={2.4} className="plus-icon" />
                <span>{l('Добавить', 'Add')}</span>
              </button>
            </Tooltip>
          </>
        )}

        <Tooltip title={l('Настройки', 'Settings')} placement="bottom" align="right">
          <button
            type="button"
            className="icon-btn settings-gear-btn"
            onClick={onOpenSettings}
            aria-label={l('Настройки', 'Settings')}
          >
            <Settings size={15} />
          </button>
        </Tooltip>
      </div>

      <div className="win-controls">
        <button
          type="button"
          className="win-btn"
          onClick={() => void window.steamDock.window.minimize()}
          aria-label={l('Свернуть', 'Minimize')}
        >
          <Minus size={13} />
        </button>
        <button
          type="button"
          className="win-btn"
          onClick={() => void window.steamDock.window.toggleMaximize()}
          aria-label={maximized ? l('Восстановить', 'Restore') : l('Развернуть', 'Maximize')}
        >
          <Square size={10.5} />
        </button>
        <button
          type="button"
          className="win-btn close"
          onClick={() => void window.steamDock.window.close()}
          aria-label={l('Закрыть', 'Close')}
        >
          <X size={14} />
        </button>
      </div>
    </header>
  );
};
