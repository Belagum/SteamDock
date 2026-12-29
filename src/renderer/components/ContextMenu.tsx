import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export type ContextMenuEntry =
  | { kind: 'divider'; id: string }
  | {
      kind: 'item';
      id: string;
      label: string;
      icon: React.ReactNode;
      danger?: boolean;
      accent?: boolean;
      disabled?: boolean;
      hint?: string;
      onClick: (shiftKey: boolean) => void;
    };

interface ContextMenuProps {
  x: number;
  y: number;
  headerTitle?: string;
  headerSubtitle?: string;
  items: ContextMenuEntry[];
  onClose: () => void;
}

const EDGE_MARGIN = 8;

export const isContextMenuShortcut = (e: { key: string; shiftKey: boolean }) =>
  e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10');

export const ContextMenu = ({
  x,
  y,
  headerTitle,
  headerSubtitle,
  items,
  onClose,
}: ContextMenuProps) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [closing, setClosing] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>({
    left: x,
    top: y,
    origin: 'top left',
  });
  const requestClose = useCallback(() => {
    if (closeTimer.current !== null) return;
    setClosing(true);
    closeTimer.current = setTimeout(onClose, 110);
  }, [onClose]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const opener = document.activeElement;
    menu?.focus({ preventScroll: true });
    return () => {
      if (closeTimer.current !== null) clearTimeout(closeTimer.current);
      const active = document.activeElement;
      if (opener instanceof HTMLElement && opener.isConnected &&
          (active === document.body || menu?.contains(active))) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const width = el.offsetWidth || el.getBoundingClientRect().width;
    const height = el.offsetHeight || el.getBoundingClientRect().height;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const flipX = x + width + EDGE_MARGIN > vw;
    const flipY = y + height + EDGE_MARGIN > vh;

    const left = Math.max(
      EDGE_MARGIN,
      Math.min(flipX ? x - width : x, vw - width - EDGE_MARGIN),
    );
    const top = Math.max(
      EDGE_MARGIN,
      Math.min(flipY ? y - height : y, vh - height - EDGE_MARGIN),
    );

    const origin = `${flipY ? 'bottom' : 'top'} ${flipX ? 'right' : 'left'}`;
    setPos({ left, top, origin });
  }, [x, y, items.length]);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        requestClose();
      }
    };
    const onWheel = (e: WheelEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) requestClose();
    };
    const onBlur = () => requestClose();
    const onKeyDown = (e: KeyboardEvent) => {
      if (!['Escape', 'ArrowDown', 'ArrowUp', 'Tab', 'Enter'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      if (closeTimer.current !== null) return;
      if (e.key === 'Escape') return requestClose();

      const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled') ?? []);
      const index = buttons.findIndex((button) => button === document.activeElement);
      if (e.key === 'Enter') {
        buttons[index]?.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: e.shiftKey }));
        return;
      }
      if (buttons.length === 0) return;
      const backwards = e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey);
      const next = backwards
        ? index <= 0 ? buttons.length - 1 : index - 1
        : (index + 1) % buttons.length;
      buttons[next]?.focus({ preventScroll: true });
      buttons[next]?.scrollIntoView({ block: 'nearest' });
    };

    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('wheel', onWheel, { passive: true });
    window.addEventListener('resize', requestClose);
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('resize', requestClose);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [requestClose]);

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      className={`context-menu ${closing ? 'closing' : ''}`}
      style={{
        left: pos.left,
        top: pos.top,
        transformOrigin: pos.origin,
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {headerTitle && (
        <>
          <div className="context-menu-header">
            <span className="context-menu-title">{headerTitle}</span>
            {headerSubtitle && (
              <span className="context-menu-subtitle">{headerSubtitle}</span>
            )}
          </div>
          <div className="context-menu-divider" />
        </>
      )}
      {items.map((entry) =>
        entry.kind === 'divider' ? (
          <div key={entry.id} className="context-menu-divider" role="separator" />
        ) : (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            tabIndex={-1}
            disabled={entry.disabled}
            className={`context-menu-item ${entry.danger ? 'danger' : ''} ${
              entry.accent ? 'accent' : ''
            }`}
            onClick={(event) => {
              if (entry.disabled || closeTimer.current !== null) return;
              onClose();
              entry.onClick(event.shiftKey);
            }}
          >
            <span className="context-menu-icon">{entry.icon}</span>
            <span className="context-menu-label">{entry.label}</span>
            {entry.hint && <span className="context-menu-hint">{entry.hint}</span>}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
};
