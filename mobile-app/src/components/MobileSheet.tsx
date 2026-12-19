import React, { useEffect, useId, useRef, useState } from 'react';

const openSheetStack: string[] = [];

type MobileSheetProps = {
  open: boolean;
  onClose: () => void;
  dismissible?: boolean;
  tall?: boolean;
  fullHeight?: boolean;
  elevated?: boolean;
  role?: 'dialog' | 'alertdialog';
  testId?: string;
  label?: string;
  children: React.ReactNode;
};

/**
 * Ergonomic bottom sheet supporting backdrop click, layered Escape key (topmost sheet only),
 * and vertical swipe-down dismissal on its handle/header without interfering with inner scroll regions.
 */
export function MobileSheet({
  open,
  onClose,
  dismissible = true,
  tall = false,
  fullHeight = false,
  elevated = false,
  role = 'dialog',
  testId,
  label,
  children,
}: MobileSheetProps) {
  const sheetId = useId();
  const dialog = useRef<HTMLDivElement | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const startYRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    const sheet = dialog.current;
    openSheetStack.push(sheetId);
    if (sheet && !sheet.contains(previous)) sheet.focus({ preventScroll: true });
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !sheet || openSheetStack.at(-1) !== sheetId) return;
      const targets = Array.from(sheet.querySelectorAll<HTMLElement>(
        'button:enabled, input:enabled, textarea:enabled, select:enabled, a[href], summary, [tabindex="0"]',
      )).filter((target) => target.getClientRects().length && target.tabIndex !== -1);
      const first = targets[0] ?? sheet;
      const last = targets.at(-1) ?? sheet;
      if (document.activeElement === (event.shiftKey ? first : last)
        || !sheet.contains(document.activeElement) || document.activeElement === sheet) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener('keydown', trap, true);
    return () => {
      window.removeEventListener('keydown', trap, true);
      if (openSheetStack.at(-1) === sheetId && previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
      const idx = openSheetStack.lastIndexOf(sheetId);
      if (idx >= 0) {
        openSheetStack.splice(idx, 1);
      }
    };
  }, [open, sheetId]);

  useEffect(() => {
    if (!open || !dismissible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      if (event.isComposing || (event as { keyCode?: number }).keyCode === 229) return;
      if (openSheetStack[openSheetStack.length - 1] !== sheetId) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, dismissible, onClose, sheetId]);

  useEffect(() => {
    if (!open) {
      setDragOffsetY(0);
      startYRef.current = null;
    }
  }, [open]);

  if (!open) return null;

  const handleTouchStart = (e: React.TouchEvent) => {
    if (!dismissible) return;
    startYRef.current = e.touches[0]?.clientY ?? null;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (!dismissible || startYRef.current === null) return;
    const currentY = e.touches[0]?.clientY ?? startYRef.current;
    const delta = currentY - startYRef.current;
    if (delta > 0) {
      setDragOffsetY(Math.min(delta, 220));
    }
  };

  const handleTouchEnd = () => {
    if (!dismissible) return;
    const shouldClose = dragOffsetY > 76;
    startYRef.current = null;
    setDragOffsetY(0);
    if (shouldClose) {
      onClose();
    }
  };

  return (
    <div
      className={`sheet-backdrop ${elevated ? 'sheet-backdrop--elevated' : ''}`}
      ref={dialog}
      tabIndex={-1}
      aria-label={label}
      role={role}
      aria-modal="true"
      data-testid={testId}
      onClick={(e) => {
        if (dismissible && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className={`sheet ${tall ? 'sheet--tall' : ''} ${fullHeight ? 'sheet--full' : ''}`}
        style={
          dragOffsetY > 0
            ? { transform: `translateY(${dragOffsetY}px)`, transition: 'none' }
            : undefined
        }
      >
        <div
          className="sheet__handle-bar"
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          aria-hidden="true"
        >
          <span className="sheet__handle" />
        </div>
        {children}
      </div>
    </div>
  );
}
