import type { AppMode } from '@shared/types';
import { KeyRound, Monitor, Shield } from 'lucide-react';
import { useI18n } from '../i18n';
import { Tooltip } from './Tooltip';

interface ModeRailProps {
  mode: AppMode;
  vaultCount: number;
  pcCount: number;
  guardCount: number;
  vaultBannedCount: number;
  pcBannedCount: number;
  guardPendingCount: number;
  onChange: (mode: AppMode) => void;
}

export const ModeRail = ({
  mode,
  vaultCount,
  pcCount,
  guardCount,
  vaultBannedCount,
  pcBannedCount,
  guardPendingCount,
  onChange,
}: ModeRailProps) => {
  const { l } = useI18n();
  const activeIndex = mode === 'vault' ? 0 : mode === 'pc' ? 1 : 2;

  return (
    <aside className="mode-rail" aria-label={l('Режим приложения', 'Application mode')}>
      <div className="mode-rail-track" role="tablist" aria-orientation="vertical">
        <div
          className="mode-rail-thumb"
          style={{ transform: `translateY(${activeIndex * 100}%)` }}
          aria-hidden="true"
        >
          <span className="mode-rail-indicator" />
        </div>

        <Tooltip
          title={l('Токены', 'Tokens')}
          shortcut="Ctrl 1"
          description={l(
            'Ваши добавленные аккаунты (по токену или паролю) с полной проверкой VAC Live и временных банов CS2.',
            'Your saved accounts (refresh token or password) with full CS2 VAC Live and cooldown checks.',
          )}
          placement="bottom"
          align="left"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'vault'}
            className={`mode-rail-btn ${mode === 'vault' ? 'active' : ''}`}
            onClick={() => onChange('vault')}
          >
            <span className="mode-rail-icon-wrap">
              <KeyRound size={20} strokeWidth={1.85} />
              <span className={`mode-rail-badge ${vaultBannedCount > 0 ? 'has-ban' : ''}`}>
                {vaultCount}
              </span>
            </span>
            <span className="mode-rail-label">{l('Токены', 'Tokens')}</span>
          </button>
        </Tooltip>

        <Tooltip
          title={l('На ПК', 'On PC')}
          shortcut="Ctrl 2"
          description={l(
            'Все аккаунты Steam, найденные на этом компьютере (loginusers.vdf). Быстрый вход, проверка и удаление.',
            'Steam accounts detected on this PC (loginusers.vdf). One-click switch, background check, and cleanup.',
          )}
          placement="bottom"
          align="left"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'pc'}
            className={`mode-rail-btn ${mode === 'pc' ? 'active' : ''}`}
            onClick={() => onChange('pc')}
          >
            <span className="mode-rail-icon-wrap">
              <Monitor size={20} strokeWidth={1.85} />
              <span className={`mode-rail-badge ${pcBannedCount > 0 ? 'has-ban' : ''}`}>
                {pcCount}
              </span>
            </span>
            <span className="mode-rail-label">{l('На ПК', 'On PC')}</span>
          </button>
        </Tooltip>

        <Tooltip
          title={l('Steam Guard', 'Steam Guard')}
          shortcut="Ctrl 3"
          description={l(
            'Мобильные аутентификаторы: живые коды, подтверждения трейдов и маркета, QR и push-входы, устройства и maFile.',
            'Mobile authenticators: live codes, trade & market confirmations, QR & push sign-ins, devices, and maFile.',
          )}
          placement="bottom"
          align="left"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'guard'}
            className={`mode-rail-btn ${mode === 'guard' ? 'active' : ''}`}
            onClick={() => onChange('guard')}
          >
            <span className="mode-rail-icon-wrap">
              <Shield size={20} strokeWidth={1.85} />
              <span className={`mode-rail-badge ${guardPendingCount > 0 ? 'has-pending' : ''}`}>
                {guardPendingCount > 0 ? guardPendingCount : guardCount}
              </span>
            </span>
            <span className="mode-rail-label">Guard</span>
          </button>
        </Tooltip>
      </div>
    </aside>
  );
};
