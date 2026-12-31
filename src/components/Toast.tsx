import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from './Icon';
import { ToastContext, useToasts, type ToastController } from '../lib/toast';
import { findSpot, overlaps, readObstacles, type Anchor } from '../lib/toastPlacement';

/** `status` is a success result; `alert` is a failure and stays until dismissed. */
export type ToastTone = 'status' | 'alert' | 'info' | 'warning';
/** One optional follow-up a toast offers, e.g. "撤销" after a revert. */
export type ToastAction = { label: string; run: () => void; /** The person closed the message, instead of its time running out. */ onClose?: () => void };
export type Toast = { id: number; tone: ToastTone; text: string; count: number; action?: ToastAction };

export const TOAST_AUTO_DISMISS_MS = 4000;
/** A toast carrying an action stays long enough to reach it (paused on hover/focus). */
export const TOAST_ACTION_DISMISS_MS = 10000;
const TOAST_DURATION: Record<ToastTone, number | null> = { status: TOAST_AUTO_DISMISS_MS, info: TOAST_AUTO_DISMISS_MS, warning: 8000, alert: null };
const TOAST_EXIT_MS = 180;

const toneIcon: Record<ToastTone, IconName> = { status: 'check', alert: 'alert', info: 'info', warning: 'alert' };

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Keeps a toast mounted briefly after it clears so the exit animation can play. */
function useRendered(item: Toast | null): { toast: Toast | null; leaving: boolean } {
  const [rendered, setRendered] = useState<Toast | null>(item);
  const [leaving, setLeaving] = useState(false);
  const renderedRef = useRef(rendered);
  renderedRef.current = rendered;

  useEffect(() => {
    if (item) {
      setRendered(item);
      setLeaving(false);
      return;
    }
    if (!renderedRef.current) return;
    if (prefersReducedMotion()) {
      setRendered(null);
      setLeaving(false);
      return;
    }
    setLeaving(true);
    const timer = window.setTimeout(() => { setRendered(null); setLeaving(false); }, TOAST_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [item]);

  return { toast: rendered, leaving };
}

function ToastItem({ toast, leaving, onDismiss }: { toast: Toast; leaving: boolean; onDismiss: () => void }) {
  const { t } = useTranslation();
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const duration = toast.action && toast.tone !== 'alert' ? TOAST_ACTION_DISMISS_MS : TOAST_DURATION[toast.tone];
  const remaining = useRef(duration ?? 0);
  const startedAt = useRef(0);
  const timer = useRef<number | null>(null);

  const clearTimer = () => {
    if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; }
  };

  useEffect(() => {
    if (duration === null) return;
    remaining.current = duration;
    startedAt.current = Date.now();
    timer.current = window.setTimeout(() => dismissRef.current(), remaining.current);
    return clearTimer;
  }, [toast.id, duration]);

  function pause() {
    if (duration === null || timer.current === null) return;
    clearTimer();
    remaining.current = Math.max(120, remaining.current - (Date.now() - startedAt.current));
  }

  function close() {
    toast.action?.onClose?.();
    dismissRef.current();
  }

  function resume() {
    if (duration === null || timer.current !== null) return;
    startedAt.current = Date.now();
    timer.current = window.setTimeout(() => dismissRef.current(), remaining.current);
  }

  return (
    <div
      className="toast"
      data-tone={toast.tone}
      data-leaving={leaving || undefined}
      role={toast.tone === 'alert' ? 'alert' : 'status'}
      aria-atomic="true"
      onPointerEnter={pause}
      onPointerLeave={resume}
      onFocus={pause}
      onBlur={resume}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}
    >
      <span className="toast-icon" aria-hidden="true"><Icon name={toneIcon[toast.tone]} size={12} /></span>
      <span className="toast-text">{toast.text}</span>
      {toast.count > 1 && <span className="toast-count" data-count={toast.count} aria-hidden="true" />}
      {toast.action && <button
        type="button"
        className="toast-action"
        data-toast-action=""
        onClick={() => {
          const action = toast.action;
          dismissRef.current();
          action?.run();
        }}
      >{toast.action.label}</button>}
      <button
        type="button"
        className="toast-close"
        aria-label={toast.tone === 'alert' ? t('common.dismissError') : t('common.dismiss')}
        onClick={close}
      ><Icon name="close" size={12} /></button>
      {duration !== null && <span key={toast.id} className="toast-progress" style={{ animationDuration: `${duration}ms` }} aria-hidden="true" />}
    </div>
  );
}

/** Narrower shapes a message takes when its natural one fits nowhere; the last ones also shorten the text. */
const SHAPES = [{ width: 420, tight: false }, { width: 320, tight: false }, { width: 240, tight: false }, { width: 420, tight: true }, { width: 280, tight: true }, { width: 180, tight: true }];
const REPLACE_MS = 100;

// Where the pointer rests. A message arriving under it would take the next press and, counting as hovered, never leave.
let pointer: { x: number; y: number } | null = null;
if (typeof window !== 'undefined') {
  const track = (event: PointerEvent) => { pointer = { x: event.clientX, y: event.clientY }; };
  window.addEventListener('pointermove', track, { capture: true, passive: true });
  window.addEventListener('pointerdown', track, { capture: true, passive: true });
}

/** Puts the message at the free place nearest to its anchor. */
function settle(element: HTMLElement, anchor: Anchor, local: boolean) {
  const { hard, terminals, terminalInput, text } = readObstacles(element, true);
  if (pointer) hard.push({ left: pointer.x - 8, top: pointer.y - 8, right: pointer.x + 8, bottom: pointer.y + 8 });
  const bounds = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const home = local ? element.parentElement?.getBoundingClientRect() : null;
  element.style.left = '0'; element.style.top = '0'; element.style.bottom = 'auto';
  // Not zero when an ancestor with a transform or filter holds fixed children.
  const origin = element.getBoundingClientRect();
  const measured = SHAPES.map((shape) => {
    element.style.maxWidth = `min(${shape.width}px, calc(100vw - 40px))`;
    element.toggleAttribute('data-toast-tight', shape.tight);
    return { ...shape, size: { width: Math.max(element.offsetWidth, element.scrollWidth), height: element.offsetHeight }, maxWidth: element.style.maxWidth };
  });
  let found: { shape: (typeof measured)[number]; spot: { left: number; top: number } } | null = null;
  search: for (const tight of [false, true]) for (const terminal of terminals.length ? [terminals, terminalInput] : [terminals]) {
    for (const shape of measured) {
      if (shape.tight !== tight) continue;
      const blocked = [...hard, ...terminal];
      const spot = (home && findSpot(shape.size, home, blocked, text, anchor)) ?? findSpot(shape.size, bounds, blocked, text, anchor);
      if (spot) { found = { shape, spot }; break search; }
    }
  }
  element.toggleAttribute('data-toast-crowded', !found);
  // Not one free place even for the smallest shape: stand where the least is covered and let presses through.
  const smallest = measured[measured.length - 1];
  const { shape, spot } = found ?? { shape: smallest, spot: findSpot(smallest.size, bounds, [], [...hard, ...terminalInput], anchor) ?? { left: 0, top: 0 } };
  element.style.maxWidth = shape.maxWidth;
  element.toggleAttribute('data-toast-tight', shape.tight);
  element.style.left = `${spot.left - origin.left}px`;
  // Held at the nearer edge, a message that unfolds on hover grows into the window.
  if (!origin.left && !origin.top && spot.top + shape.size.height / 2 > bounds.bottom / 2) {
    element.style.top = 'auto';
    element.style.bottom = `${bounds.bottom - spot.top - shape.size.height}px`;
  } else element.style.top = `${spot.top - origin.top}px`;
}

/**
 * Keeps floating messages off the controls. It stands at `anchor` when that is free and otherwise at the
 * nearest free place, and moves again when the page puts a control under it (a save that brings back
 * "编辑", a scroll, a resize). While the pointer or the focus is inside it stays, so that its own buttons
 * do not slip away. It never changes the page's layout. `content` identifies what is shown;
 * `local` keeps it over its parent's area while that has room.
 */
export function ToastPlacement({ anchor = 'bottom-right', local = false, content, children }: { anchor?: Anchor; local?: boolean; content: string | number; children: ReactNode }) {
  const node = useRef<HTMLDivElement>(null);
  const place = useRef<(changed: boolean) => void>(() => {});

  useLayoutEffect(() => {
    const element = node.current;
    if (!element) return;
    let timer: number | null = null;
    let last = -Infinity;
    let stale = false;

    place.current = (changed) => {
      last = performance.now();
      const box = element.getBoundingClientRect();
      const inside = box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight;
      if (inside && element.style.left && (element.matches(':hover') || element.contains(document.activeElement))) { stale = true; return; }
      stale = false;
      if (!changed && inside) {
        const { hard, terminalInput } = readObstacles(element, false);
        if (![...hard, ...terminalInput].some((item) => overlaps(box, item))) return;
      }
      settle(element, anchor, local);
    };

    function request() {
      if (timer !== null) return;
      const wait = REPLACE_MS - (performance.now() - last);
      if (wait <= 0) { place.current(false); return; }
      timer = window.setTimeout(() => { timer = null; place.current(false); }, wait);
    }
    const resized = () => place.current(true);
    // After the pointer or focus leaves, the place may no longer be free.
    const released = () => { if (stale) window.setTimeout(() => { if (stale) request(); }); };
    const observer = new MutationObserver((records) => {
      if (records.some(({ target }) => {
        const owner = target instanceof Element ? target : target.parentElement;
        return !owner?.closest('.xterm') && !element.contains(owner);
      })) request();
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open', 'aria-expanded', 'data-state'] });
    window.addEventListener('resize', resized);
    document.addEventListener('scroll', request, true);
    document.addEventListener('transitionend', request, true);
    document.addEventListener('animationend', request, true);
    element.addEventListener('pointerleave', released);
    element.addEventListener('focusout', released);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener('resize', resized);
      document.removeEventListener('scroll', request, true);
      document.removeEventListener('transitionend', request, true);
      document.removeEventListener('animationend', request, true);
      element.removeEventListener('pointerleave', released);
      element.removeEventListener('focusout', released);
    };
  }, [anchor, local]);

  useLayoutEffect(() => { place.current(true); }, [anchor, local, content]);

  return <div ref={node} className="toast-placement" data-toast-placement="">{children}</div>;
}

/**
 * Floating feedback for one page. It stands above the page, so a message
 * appearing or leaving never pushes the page content around.
 */
export function ToastStack({ status, alert, onDismiss }: { status: Toast | null; alert: Toast | null; onDismiss: (tone: Toast['tone']) => void }) {
  const renderedAlert = useRendered(alert);
  const renderedStatus = useRendered(status);
  if (!renderedAlert.toast && !renderedStatus.toast) return null;
  return (
    <ToastPlacement content={`${renderedAlert.toast?.id ?? ''}/${renderedStatus.toast?.id ?? ''}`}><div className="toast-stack">
      {renderedAlert.toast && <ToastItem key={`alert-${renderedAlert.toast.id}`} toast={renderedAlert.toast} leaving={renderedAlert.leaving} onDismiss={() => onDismiss('alert')} />}
      {renderedStatus.toast && <ToastItem key={`status-${renderedStatus.toast.id}`} toast={renderedStatus.toast} leaving={renderedStatus.leaving} onDismiss={() => onDismiss('status')} />}
    </div></ToastPlacement>
  );
}

/** Shares a page's toast controller with its children and renders the stack. */
export function ToastScope({ toasts, children }: { toasts: ToastController; children: ReactNode }) {
  return <ToastContext.Provider value={toasts}>
    {children}
    <ToastStack status={toasts.notice} alert={toasts.error} onDismiss={toasts.dismiss} />
  </ToastContext.Provider>;
}

/** A self-contained scope for areas without their own controller. */
export function ToastHost({ children }: { children: ReactNode }) {
  const toasts = useToasts();
  return <ToastScope toasts={toasts}>{children}</ToastScope>;
}
