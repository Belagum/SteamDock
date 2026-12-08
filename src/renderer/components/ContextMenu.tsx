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
      onClick: () => void;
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

export const ContextMenu = ({
  x,
  y,
  headerTitle,
  headerSubtitle,
  items,
  onClose,
}: ContextMenuProps) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [closing, setClosing] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>({
    left: x,
    top: y,
    origin: 'top left',
  });
  const [focusIdx, setFocusIdx] = useState<number>(-1);

  const requestClose = useCallback(() => {
    if (closing) return;
    setClosing(true);
    setTimeout(onClose, 110);
  }, [closing, onClose]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const flipX = x + rect.width + EDGE_MARGIN > vw;
    const flipY = y + rect.height + EDGE_MARGIN > vh;

    const left = Math.max(
      EDGE_MARGIN,
      Math.min(flipX ? x - rect.width : x, vw - rect.width - EDGE_MARGIN),
    );
    const top = Math.max(
      EDGE_MARGIN,
      Math.min(flipY ? y - rect.height : y, vh - rect.height - EDGE_MARGIN),
    );

    const origin = `${flipY ? 'bottom' : 'top'} ${flipX ? 'right' : 'left'}`;
    setPos({ left, top, origin });
  }, [x, y, items.length]);

  const enabledIndices = items.reduce<number[]>((acc, entry, idx) => {
    if (entry.kind === 'item' && !entry.disabled) acc.push(idx);
    return acc;
  }, []);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        requestClose();
      }
    };
    const onScrollOrResize = () => requestClose();
    const onBlur = () => requestClose();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        requestClose();
        return;
      }
      if (enabledIndices.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        setFocusIdx((cur) => {
          const posInList = enabledIndices.indexOf(cur);
          return enabledIndices[(posInList + 1) % enabledIndices.length]!;
        });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setFocusIdx((cur) => {
          const posInList = enabledIndices.indexOf(cur);
          const next = posInList <= 0 ? enabledIndices.length - 1 : posInList - 1;
          return enabledIndices[next]!;
        });
      } else if (e.key === 'Enter' && focusIdx >= 0) {
        const entry = items[focusIdx];
        if (entry?.kind === 'item' && !entry.disabled) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
          entry.onClick();
        }
      }
    };

    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('wheel', onScrollOrResize, { passive: true });
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('wheel', onScrollOrResize);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [enabledIndices, focusIdx, items, onClose, requestClose]);

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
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
      {items.map((entry, idx) =>
        entry.kind === 'divider' ? (
          <div key={entry.id} className="context-menu-divider" role="separator" />
        ) : (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            disabled={entry.disabled}
            className={`context-menu-item ${entry.danger ? 'danger' : ''} ${
              entry.accent ? 'accent' : ''
            } ${focusIdx === idx ? 'focused' : ''}`}
            onMouseEnter={() => {
              if (!entry.disabled) setFocusIdx(idx);
            }}
            onMouseLeave={() => setFocusIdx(-1)}
            onClick={() => {
              if (entry.disabled) return;
              onClose();
              entry.onClick();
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
