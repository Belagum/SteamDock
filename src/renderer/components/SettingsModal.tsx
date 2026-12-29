import type { AppLanguage, AppSettings, SteamStatus } from '@shared/types';
import { ArrowUpRight, FolderOpen, LogOut, RotateCcw, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { steamInvisibleDescription, useI18n } from '../i18n';
import { Tooltip } from './Tooltip';

export type LoginSetting = 'steamInvisible' | 'unsubscribeWorkshopOnLogin';

interface SettingsModalProps {
  settings: AppSettings;
  steamStatus: SteamStatus | null;
  savingLoginSetting: boolean;
  onToggleLoginSetting: (setting: LoginSetting) => Promise<void>;
  onUpdate: (patch: Partial<AppSettings>) => Promise<boolean>;
  onPickFolder: () => Promise<void>;
  onClearSession: () => Promise<void>;
  onClose: () => void;
  onOpenUpdates: () => void;
  version?: string;
}

export const SettingsModal = ({
  settings,
  steamStatus,
  savingLoginSetting,
  onToggleLoginSetting,
  onUpdate,
  onPickFolder,
  onClearSession,
  onClose,
  onOpenUpdates,
  version,
}: SettingsModalProps) => {
  const { l } = useI18n();
  const [clearing, setClearing] = useState(false);
  const [closing, setClosing] = useState(false);
  const workshopTitle = l('Отписываться от всего в Мастерской при входе', 'Unsubscribe from all Workshop items on sign-in');

  const requestClose = () => {
    if (closing) return;
    setClosing(true);
    setTimeout(onClose, 135);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') requestClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closing]);

  const handleClear = async () => {
    setClearing(true);
    try {
      await onClearSession();
    } finally {
      setClearing(false);
    }
  };

  return (
    <div
      className={`modal-backdrop ${closing ? 'closing' : ''}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div className="modal">
        <div className="modal-header">
          <h2 className="modal-title">{l('Настройки', 'Settings')}</h2>
          <button
            type="button"
            className="icon-btn"
            onClick={requestClose}
            aria-label={l('Закрыть', 'Close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          <div className="setting-row">
            <div className="setting-info">
              <span className="setting-name">{l('Обновления', 'Updates')}</span>
              {version && <span className="setting-desc">SteamDock {version}</span>}
            </div>
            <button type="button" className="btn btn-secondary" onClick={onOpenUpdates}>
              {l('Открыть', 'Open')} <ArrowUpRight size={14} />
            </button>
          </div>
          <div className="setting-row">
            <div className="setting-info">
              <span className="setting-name">{l('Язык интерфейса', 'Language')}</span>
              <span className="setting-desc">
                {l(
                  'При первом запуске определяется по языку ОС',
                  'Auto-detected from OS on first launch',
                )}
              </span>
            </div>
            <div
              className="segment-group cols-2"
              role="tablist"
              aria-label={l('Язык интерфейса', 'Language')}
            >
              <span
                className="segment-thumb"
                style={{
                  transform: `translateX(${settings.language === 'en' ? 0 : 100}%)`,
                }}
                aria-hidden="true"
              />
              {(
                [
                  ['en', 'English'],
                  ['ru', 'Русский'],
                ] as readonly [AppLanguage, string][]
              ).map(([code, label]) => (
                <button
                  key={code}
                  type="button"
                  role="tab"
                  aria-selected={settings.language === code}
                  className={`segment-btn ${settings.language === code ? 'active' : ''}`}
                  onClick={() => void onUpdate({ language: code })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <span className="setting-name">{l('Папка Steam', 'Steam folder')}</span>
              <span className="setting-desc mono">
                {steamStatus?.path ??
                  l('Не найдена — выберите папку с Steam.exe', 'Not found — select folder with Steam.exe')}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              {settings.steamPath && (
                <Tooltip
                  title={l('Сбросить на автопоиск', 'Reset to auto-detect')}
                  placement="top"
                  align="right"
                >
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => void onUpdate({ steamPath: null })}
                    aria-label={l('Сбросить на автопоиск', 'Reset to auto-detect')}
                  >
                    <RotateCcw size={13.5} />
                  </button>
                </Tooltip>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void onPickFolder()}
              >
                <FolderOpen size={13.5} />
                <span>{l('Выбрать', 'Browse')}</span>
              </button>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <span className="setting-name">
                {l('Входить в режиме «Невидимка»', 'Sign in as Invisible')}
              </span>
              <span className="setting-desc">
                {steamInvisibleDescription(settings.steamInvisible, settings.language)}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-label={l('Входить в режиме «Невидимка»', 'Sign in as Invisible')}
              aria-checked={settings.steamInvisible}
              className={`toggle ${settings.steamInvisible ? 'on' : ''}`}
              disabled={savingLoginSetting}
              onClick={() => void onToggleLoginSetting('steamInvisible')}
            />
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <span className="setting-name">{workshopTitle}</span>
              <span className="setting-desc workshop-desc" id="workshop-description">
                {l(
                  'При входе снимает подписки выбранного аккаунта сразу во всех играх. После отправки отменить отписку нельзя. Исключения задаются в меню аккаунта.',
                  'On sign-in, SteamDock requests bulk removal of subscriptions across all games. Once sent, it can’t be canceled. Right-click an account to add an exception.',
                )}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-label={workshopTitle}
              aria-describedby="workshop-description"
              aria-checked={settings.unsubscribeWorkshopOnLogin}
              className={`toggle ${settings.unsubscribeWorkshopOnLogin ? 'on' : ''}`}
              disabled={savingLoginSetting}
              onClick={() => void onToggleLoginSetting('unsubscribeWorkshopOnLogin')}
            />
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <span className="setting-name">
                {l('Сбросить текущую сессию Steam', 'Clear current Steam session')}
              </span>
              <span className="setting-desc">
                {l(
                  'Закроет Steam и удалит данные входа для текущего аккаунта',
                  'Closes Steam and clears sign-in data for the current account',
                )}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-danger"
              disabled={clearing}
              onClick={() => void handleClear()}
            >
              <LogOut size={13.5} />
              <span>{clearing ? l('Очистка…', 'Clearing…') : l('Сбросить', 'Clear')}</span>
            </button>
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={requestClose}>
            {l('Готово', 'Done')}
          </button>
        </div>
      </div>
    </div>
  );
};
