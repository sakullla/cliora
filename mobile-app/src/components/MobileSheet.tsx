import React, { useEffect, useRef, useState } from 'react';

type MobileSheetProps = {
  open: boolean;
  onClose: () => void;
  dismissible?: boolean;
  tall?: boolean;
  role?: 'dialog' | 'alertdialog';
  testId?: string;
  children: React.ReactNode;
};

/**
 * Ergonomic bottom sheet supporting backdrop click, Escape key, and vertical swipe-down
 * dismissal on its handle/header without interfering with inner scroll regions.
 */
export function MobileSheet({
  open,
  onClose,
  dismissible = true,
  tall = false,
  role = 'dialog',
  testId,
  children,
}: MobileSheetProps) {
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const startYRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open || !dismissible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, dismissible, onClose]);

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
      className="sheet-backdrop"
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
        className={`sheet ${tall ? 'sheet--tall' : ''}`}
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
