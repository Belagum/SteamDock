import type { AppSettings, SteamStatus } from '@shared/types';
import { Check, ChevronUp, FolderOpen, RotateCcw, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { Tooltip } from './Tooltip';

interface SteamPathPopoverProps {
  settings: AppSettings;
  status: SteamStatus | null;
  onSelectPath: (path: string | null) => Promise<void>;
  onPickFolder: () => Promise<void>;
  onRemoveSaved: (path: string) => Promise<void>;
}

const samePath = (a: string, b: string) =>
  a.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() ===
  b.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

export const SteamPathPopover = ({
  settings,
  status,
  onSelectPath,
  onPickFolder,
  onRemoveSaved,
}: SteamPathPopoverProps) => {
  const { l } = useI18n();
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const closeMenu = () => {
    if (!open || closing) return;
    setClosing(true);
    setTimeout(() => {
      setOpen(false);
      setClosing(false);
    }, 125);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        closeMenu();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenu();
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, closing]);

  const entries = useMemo(() => {
    const out: { path: string; isAuto: boolean; isSavedOnly: boolean }[] = [];
    const detected = status?.detectedPaths ?? [];
    const autoPath = status?.autoPath ?? null;

    for (const p of detected) {
      out.push({
        path: p,
        isAuto: autoPath !== null && samePath(p, autoPath),
        isSavedOnly: false,
      });
    }
    for (const p of settings.steamPaths ?? []) {
      if (!out.some((item) => samePath(item.path, p))) {
        out.push({ path: p, isAuto: false, isSavedOnly: true });
      }
    }
    return out;
  }, [status, settings.steamPaths]);

  const found = status?.found ?? false;
  const currentPath = status?.path ?? null;

  return (
    <div ref={rootRef} style={{ position: 'relative', minWidth: 0, display: 'flex' }}>
      <Tooltip
        title={found ? l('Папка Steam', 'Steam folder') : l('Steam не найден', 'Steam not found')}
        description={
          found
            ? l(
                'Нажмите, чтобы выбрать другую папку Steam или переключиться между несколькими установками.',
                'Click to pick a different Steam folder or switch between multiple installations.',
              )
            : l(
                'Нажмите, чтобы вручную указать папку, где находится Steam.exe.',
                'Click to manually select the folder containing Steam.exe.',
              )
        }
        placement="top"
        align="left"
        disabled={open}
      >
        <button
          type="button"
          className={`steam-trigger ${open ? 'open' : ''} ${status && !found ? 'missing' : ''}`}
          onClick={() => (open ? closeMenu() : setOpen(true))}
          aria-expanded={open}
          aria-haspopup="menu"
        >
          <span className={`status-dot ${found ? 'ok' : 'err'}`} />
          <span className="status-label">
            {found ? 'Steam' : l('Steam не найден', 'Steam not found')}
          </span>
          <span className="status-path">
            {currentPath ?? l('Выбрать папку…', 'Select folder…')}
          </span>
          <ChevronUp size={13} className="status-chevron" />
        </button>
      </Tooltip>

      {open && (
        <div
          className={`path-popover ${closing ? 'closing' : ''}`}
          role="menu"
          aria-label={l('Выбор папки Steam', 'Select Steam folder')}
        >
          <div className="popover-title">{l('Папка Steam', 'Steam folder')}</div>

          {entries.length === 0 ? (
            <div style={{ padding: '6px 9px', fontSize: 12, color: 'var(--text-muted)' }}>
              {l(
                'Установленный Steam не обнаружен автоматически.',
                'No Steam installation detected automatically.',
              )}
            </div>
          ) : (
            entries.map((entry) => {
              const isActive =
                currentPath !== null && samePath(currentPath, entry.path);
              return (
                <div key={entry.path} className="popover-row">
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={isActive}
                    className={`popover-item ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      setOpen(false);
                      void onSelectPath(entry.isAuto ? null : entry.path);
                    }}
                  >
                    <span className="popover-check">
                      {isActive && <Check size={13} />}
                    </span>
                    <span className="popover-path" title={entry.path}>
                      {entry.path}
                    </span>
                    {entry.isAuto && <span className="popover-tag">{l('авто', 'auto')}</span>}
                  </button>
                  {entry.isSavedOnly && (
                    <button
                      type="button"
                      className="popover-remove"
                      aria-label={l(`Удалить путь ${entry.path}`, `Remove path ${entry.path}`)}
                      onClick={(e) => {
                        e.stopPropagation();
                        void onRemoveSaved(entry.path);
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              );
            })
          )}

          <div className="popover-divider" />

          <button
            type="button"
            role="menuitem"
            className="popover-item"
            onClick={() => {
              setOpen(false);
              void onPickFolder();
            }}
          >
            <span className="popover-check" style={{ color: 'var(--text-secondary)' }}>
              <FolderOpen size={13} />
            </span>
            <span style={{ fontSize: 12.5, fontWeight: 480 }}>
              {l('Выбрать папку Steam…', 'Select Steam folder…')}
            </span>
          </button>

          {status?.isCustom && status.autoPath && (
            <button
              type="button"
              role="menuitem"
              className="popover-item"
              onClick={() => {
                setOpen(false);
                void onSelectPath(null);
              }}
            >
              <span className="popover-check" style={{ color: 'var(--text-secondary)' }}>
                <RotateCcw size={12} />
              </span>
              <span style={{ fontSize: 12.5, fontWeight: 480 }}>
                {l('Сбросить на автопоиск', 'Reset to auto-detect')}
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
