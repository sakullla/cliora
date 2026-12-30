import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { IconX } from './Icons';
import styles from './BottomSheet.module.css';

const openSheetStack: string[] = [];
const SWIPE_SLOP_PX = 8;
const DISMISS_DISTANCE_PX = 76;
const FLICK_VELOCITY_PX_MS = 0.45;
const FLICK_MIN_DISTANCE_PX = 36;

function findScrolledAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  let el: Element | null = target;
  while (el && el !== boundary) {
    if (el.scrollHeight > el.clientHeight + 1 && el.scrollTop > 1) {
      const style = window.getComputedStyle(el);
      if (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay') {
        return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

export type BottomSheetProps = {
  open: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  dismissible?: boolean;
  tall?: boolean;
  role?: 'dialog' | 'alertdialog';
  testId?: string;
  headerAction?: React.ReactNode;
  /** A short action row that stays in reach while the body scrolls. */
  footer?: React.ReactNode;
  children: React.ReactNode;
};

/**
 * A sheet is a drag handle, a title and its content. A tap beside it, a swipe down, Escape and the system
 * back all close it. The close button remains visible on touch screens and while the body scrolls.
 */
export function BottomSheet({
  open,
  onClose,
  title,
  subtitle,
  dismissible = true,
  tall = false,
  role = 'dialog',
  testId,
  headerAction,
  footer,
  children,
}: BottomSheetProps) {
  const { t } = useMobileI18n();
  const sheetId = useId();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;
  const [dragOffsetY, setDragOffsetY] = useState(0);

  useBackHandler(
    BACK_PRIORITY.MODAL_OVERLAY,
    open,
    () => {
      if (dismissibleRef.current) onCloseRef.current();
      return true;
    },
    { swipeBack: false, id: testId ?? 'bottom-sheet' },
  );

  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement;
    openSheetStack.push(sheetId);
    const el = backdropRef.current;
    if (el && !el.contains(prev)) el.focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (openSheetStack.at(-1) !== sheetId) return;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (dismissibleRef.current) onCloseRef.current();
      } else if (event.key === 'Tab' && el) {
        const controls = [...el.querySelectorAll<HTMLElement>(
          'button, input, textarea, select, a[href], summary, [tabindex], [contenteditable="true"]',
        )].filter(node => node.tabIndex >= 0 && !node.matches(':disabled') && !node.closest('[inert]') && node.getClientRects().length);
        const index = controls.indexOf(document.activeElement as HTMLElement);
        if (index < 0 || (event.shiftKey ? index === 0 : index === controls.length - 1)) {
          event.preventDefault();
          (controls[event.shiftKey ? controls.length - 1 : 0] ?? el).focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (openSheetStack.at(-1) === sheetId && prev instanceof HTMLElement && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
      const idx = openSheetStack.lastIndexOf(sheetId);
      if (idx >= 0) openSheetStack.splice(idx, 1);
    };
  }, [open, sheetId]);

  useEffect(() => {
    if (!open) {
      setDragOffsetY(0);
      return;
    }
    const sheetEl = sheetRef.current;
    if (!sheetEl) return;

    let phase: 'idle' | 'pending' | 'dragging' | 'cancelled' = 'idle';
    let touchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let lastTime = 0;
    let vy = 0;
    let offset = 0;
    let startedInHeader = false;
    let targetEl: EventTarget | null = null;

    const findTouch = (list: TouchList, id: number): Touch | null => {
      for (let i = 0; i < list.length; i += 1) {
        const t = list.item(i);
        if (t && t.identifier === id) return t;
      }
      return null;
    };

    const reset = () => {
      const hadOffset = phase === 'dragging' || offset > 0;
      phase = 'idle';
      touchId = null;
      vy = 0;
      offset = 0;
      targetEl = null;
      if (hadOffset) setDragOffsetY(0);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (!dismissibleRef.current || e.touches.length !== 1) {
        reset();
        return;
      }
      if (e.target instanceof Element && e.target.closest('textarea, input, [contenteditable="true"], [data-sheet-no-drag]')) {
        reset();
        return;
      }
      const inHeader =
        e.target instanceof Element &&
        Boolean(e.target.closest('[data-sheet-drag-handle="true"]'));
      if (!inHeader && findScrolledAncestor(e.target, sheetEl)) return;
      const touch = e.touches.item(0);
      if (!touch) return;
      phase = 'pending';
      touchId = touch.identifier;
      startX = touch.clientX;
      startY = touch.clientY;
      lastY = touch.clientY;
      lastTime = e.timeStamp || performance.now();
      startedInHeader = inHeader;
      targetEl = e.target;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (phase === 'idle' || phase === 'cancelled' || touchId === null) return;
      const touch = findTouch(e.touches, touchId);
      if (!touch || !dismissibleRef.current) {
        reset();
        return;
      }
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      const now = e.timeStamp || performance.now();

      if (phase === 'pending') {
        if (Math.hypot(dx, dy) < SWIPE_SLOP_PX) return;
        if (
          dy <= 0 ||
          Math.abs(dx) > dy * 1.15 ||
          (!startedInHeader && findScrolledAncestor(targetEl, sheetEl))
        ) {
          phase = 'cancelled';
          return;
        }
        phase = 'dragging';
      }

      if (phase === 'dragging') {
        if (e.cancelable) e.preventDefault();
        const dt = now - lastTime;
        if (dt > 0) {
          const instVy = (touch.clientY - lastY) / dt;
          vy = vy === 0 ? instVy : vy * 0.35 + instVy * 0.65;
          lastY = touch.clientY;
          lastTime = now;
        }
        offset = Math.max(0, Math.min(dy, 260));
        setDragOffsetY(offset);
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (phase !== 'dragging') {
        reset();
        return;
      }
      const now = e.timeStamp || performance.now();
      const effectiveVy = now - lastTime > 90 ? 0 : vy;
      const shouldClose =
        dismissibleRef.current &&
        (offset > DISMISS_DISTANCE_PX ||
          (effectiveVy > FLICK_VELOCITY_PX_MS && offset > FLICK_MIN_DISTANCE_PX));
      reset();
      if (shouldClose) onCloseRef.current();
    };

    sheetEl.addEventListener('touchstart', onTouchStart, { passive: true });
    sheetEl.addEventListener('touchmove', onTouchMove, { passive: false });
    sheetEl.addEventListener('touchend', onTouchEnd, { passive: true });
    sheetEl.addEventListener('touchcancel', reset, { passive: true });

    return () => {
      sheetEl.removeEventListener('touchstart', onTouchStart);
      sheetEl.removeEventListener('touchmove', onTouchMove);
      sheetEl.removeEventListener('touchend', onTouchEnd);
      sheetEl.removeEventListener('touchcancel', reset);
    };
  }, [open]);

  if (!open) return null;

  // On the body: inside another sheet, its transform would be what `position: fixed` is measured from.
  return createPortal(
    <div
      ref={backdropRef}
      className={styles.backdrop}
      tabIndex={-1}
      role={role}
      aria-modal="true"
      aria-label={title}
      data-testid={testId}
      onClick={(e) => {
        if (dismissible && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={sheetRef}
        className={`${styles.sheet} ${tall ? styles.tall : ''}`}
        data-toast-floor
        style={
          dragOffsetY > 0
            ? { transform: `translateY(${dragOffsetY}px)`, transition: 'none' }
            : undefined
        }
      >
        <div className={styles.handleBar} data-sheet-drag-handle="true" aria-hidden="true">
          <span className={styles.handle} />
        </div>
        {(title || headerAction || dismissible) && (
          <div className={styles.header} data-sheet-drag-handle="true">
            {dismissible && (
              <button
                type="button"
                className={styles.closeBtn}
                onClick={onClose}
                aria-label={t('common.close')}
                data-testid={testId ? `${testId}-close` : undefined}
              >
                <IconX size={20} />
              </button>
            )}
            <div className={styles.headerText}>
              {title && <h2 className={styles.title} title={title}>{title}</h2>}
              {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
            </div>
            {headerAction && <div className={styles.headerActions}>{headerAction}</div>}
          </div>
        )}
        <div className={styles.body}>{children}</div>
        {footer && <div className={styles.footer}>{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
