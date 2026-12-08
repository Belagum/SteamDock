import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface TooltipProps {
  title: string;
  description?: ReactNode;
  shortcut?: string;
  placement?: 'top' | 'bottom';
  align?: 'left' | 'center' | 'right';
  delay?: number;
  disabled?: boolean;
  children: ReactNode;
}

const GAP = 8;
const MARGIN = 10;

export const Tooltip = ({
  title,
  description,
  shortcut,
  placement = 'top',
  align = 'center',
  delay = 180,
  disabled = false,
  children,
}: TooltipProps) => {
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);

  const hide = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setOpen(false);
    setCoords(null);
  };

  const show = () => {
    if (disabled) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setOpen(true);
    }, delay);
  };

  useEffect(() => {
    if (disabled) hide();
  }, [disabled]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !bubbleRef.current) return;
    const a = anchorRef.current.getBoundingClientRect();
    const b = bubbleRef.current.getBoundingClientRect();

    let left =
      align === 'left'
        ? a.left
        : align === 'right'
          ? a.right - b.width
          : a.left + a.width / 2 - b.width / 2;

    left = Math.max(MARGIN, Math.min(left, window.innerWidth - b.width - MARGIN));

    let top = placement === 'top' ? a.top - b.height - GAP : a.bottom + GAP;
    if (placement === 'top' && top < MARGIN) top = a.bottom + GAP;
    if (placement === 'bottom' && top + b.height > window.innerHeight - MARGIN) {
      top = a.top - b.height - GAP;
    }

    setCoords({ top, left });
  }, [open, placement, align, title, description]);

  return (
    <span
      ref={anchorRef}
      className="tooltip-anchor"
      onMouseEnter={show}
      onMouseLeave={hide}
      onMouseDown={hide}
      onFocus={show}
      onBlur={hide}
    >
      {children}
      {open &&
        !disabled &&
        createPortal(
          <div
            ref={bubbleRef}
            role="tooltip"
            className="tooltip-bubble"
            data-placement={placement}
            style={
              coords
                ? { top: coords.top, left: coords.left }
                : { top: -9999, left: -9999, opacity: 0 }
            }
          >
            <div className="tooltip-head">
              <span>{title}</span>
              {shortcut && <kbd className="kbd">{shortcut}</kbd>}
            </div>
            {description && <div className="tooltip-desc">{description}</div>}
          </div>,
          document.body,
        )}
    </span>
  );
};
