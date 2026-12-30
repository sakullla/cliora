import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../../lib/backNavigation';
import { IconChevronLeft, IconChevronRight, IconX } from '../Icons';
import styles from './ZoomViewer.module.css';

const MIN_SCALE = 0.5;
const MAX_SCALE = 4;
type Point = { x: number; y: number };
type View = Point & { scale: number };
const fit: View = { scale: 1, x: 0, y: 0 };

export type Gallery = { index: number; count: number; step: (delta: number) => void };
type Props = {
  title: string;
  kind: 'media' | 'mermaid';
  children: ReactNode;
  onClose: () => void;
  gallery?: Gallery;
};

/** Pinch around the fingers, drag, or use a keyboard. The original opening control gets focus back. */
export function ZoomViewer({ title, kind, children, onClose, gallery }: Props) {
  const { t } = useMobileI18n();
  const [view, setView] = useState(fit);
  const current = useRef(fit);
  const [dragging, setDragging] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const actions = useRef({ onClose, gallery });
  actions.current = { onClose, gallery };
  const pointers = useRef(new Map<number, Point>());
  const drag = useRef<{ start: Point; view: View; moved: boolean } | null>(null);
  const tap = useRef<(Point & { at: number }) | null>(null);

  useBackHandler(BACK_PRIORITY.LIGHTBOX, true, () => {
    onClose();
    return true;
  }, { id: `${kind}-lightbox` });

  const move = useCallback((next: View) => {
    const frame = stage.current;
    const content = canvas.current;
    if (!frame || !content) return;
    const dx = Math.max(0, (content.offsetWidth * next.scale - frame.clientWidth) / 2);
    const dy = Math.max(0, (content.offsetHeight * next.scale - frame.clientHeight) / 2);
    current.current = {
      scale: next.scale,
      x: Math.min(dx, Math.max(-dx, next.x)),
      y: Math.min(dy, Math.max(-dy, next.y)),
    };
    setView(current.current);
  }, []);

  const reset = useCallback(() => {
    current.current = fit;
    setView(fit);
    tap.current = null;
    drag.current = null;
    pointers.current.clear();
    setDragging(false);
  }, []);
  useLayoutEffect(() => { reset(); }, [gallery?.index, reset]);

  const zoom = useCallback((next: number, from?: Point, to = from) => {
    if (!stage.current) return;
    const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, next));
    const box = stage.current.getBoundingClientRect();
    const previous = current.current;
    const ratio = scale / previous.scale;
    const px = from ? from.x - box.left - box.width / 2 : 0;
    const py = from ? from.y - box.top - box.height / 2 : 0;
    move({
      scale,
      x: px - (px - previous.x) * ratio + (from && to ? to.x - from.x : 0),
      y: py - (py - previous.y) * ratio + (from && to ? to.y - from.y : 0),
    });
  }, [move]);
  const zoomBy = useCallback((delta: number) => zoom(current.current.scale + delta), [zoom]);

  useEffect(() => {
    const before = document.activeElement;
    close.current?.focus({ preventScroll: true });
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return;
      const { gallery, onClose } = actions.current;
      switch (event.key) {
        case 'Tab': {
          const buttons = Array.from(dialog.current?.querySelectorAll('button:enabled') ?? []) as HTMLButtonElement[];
          const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next = i < 0 ? 0 : (i + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
          buttons[next]?.focus({ preventScroll: true });
          break;
        }
        case 'Escape': onClose(); break;
        case '+': case '=': zoomBy(0.25); break;
        case '-': zoomBy(-0.25); break;
        case '0': reset(); break;
        case 'ArrowRight': case 'ArrowLeft': case 'ArrowUp': case 'ArrowDown': {
          const x = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
          const y = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
          const view = current.current;
          if (gallery && x && view.scale <= 1) gallery.step(x);
          else move({ ...view, x: view.x - x * 60, y: view.y - y * 60 });
          break;
        }
        default: return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const frame = stage.current!;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.deltaY) zoom(current.current.scale + (event.deltaY < 0 ? 0.15 : -0.15), { x: event.clientX, y: event.clientY });
    };
    const size = new ResizeObserver(() => move(current.current));
    size.observe(frame);
    window.addEventListener('keydown', keydown, true);
    frame.addEventListener('wheel', wheel, { passive: false });
    return () => {
      window.removeEventListener('keydown', keydown, true);
      frame.removeEventListener('wheel', wheel);
      size.disconnect();
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, [move, reset, zoom, zoomBy]);

  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    drag.current = pointers.current.size === 1 ? { start: point, view: current.current, moved: false } : null;
    if (!drag.current) tap.current = null;
  };

  const track = (event: ReactPointerEvent<HTMLDivElement>) => {
    const previous = pointers.current.get(event.pointerId);
    if (!previous) return;
    const next = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, next);
    if (pointers.current.size === 2) {
      const other = [...pointers.current.values()].find(item => item !== next)!;
      const midpoint = (p: Point) => ({ x: (other.x + p.x) / 2, y: (other.y + p.y) / 2 });
      const distance = (p: Point) => Math.max(1, Math.hypot(other.x - p.x, other.y - p.y));
      zoom(current.current.scale * distance(next) / distance(previous), midpoint(previous), midpoint(next));
    } else if (drag.current) {
      const { start, view } = drag.current;
      const x = next.x - start.x;
      const y = next.y - start.y;
      if (Math.hypot(x, y) < 6 && !drag.current.moved) return;
      drag.current.moved = true;
      tap.current = null;
      setDragging(true);
      move({ scale: view.scale, x: view.x + x, y: view.y + y });
    }
  };

  const end = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(event.pointerId)) return;
    const gesture = drag.current;
    drag.current = null;
    setDragging(false);
    if (!gesture || event.type !== 'pointerup') return;
    const { start, moved } = gesture;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (gallery && gesture.view.scale <= 1 && Math.abs(dx) > 54 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      gallery.step(dx < 0 ? 1 : -1);
    } else if (!moved) {
      const last = tap.current;
      const at = performance.now();
      if (last && at - last.at < 310 && Math.hypot(last.x - start.x, last.y - start.y) < 36) {
        if (current.current.scale > 1) reset();
        else zoom(2, start);
        tap.current = null;
      } else tap.current = { at, ...start };
    }
  };

  return createPortal(
    <div className={styles.overlay} ref={dialog} role="dialog" aria-modal="true"
      aria-label={title} data-testid={`${kind}-lightbox`} data-swipe-back-ignore="true">
      <div className={styles.toolbar}>
        <span className={styles.toolbarTitle}>{title}</span>
        <div className={styles.controls}>
          <button type="button" className={styles.toolBtn} aria-label={t('chat.mermaid.zoomOut')}
            onClick={() => zoomBy(-0.25)} disabled={view.scale <= MIN_SCALE} data-testid={`${kind}-zoom-out`}>−</button>
          <button type="button" className={styles.toolBtn} aria-label={t('chat.mermaid.zoomReset')}
            onClick={reset} data-testid={`${kind}-zoom-reset`}>{`${Math.round(view.scale * 100)}%`}</button>
          <button type="button" className={styles.toolBtn} aria-label={t('chat.mermaid.zoomIn')}
            onClick={() => zoomBy(0.25)} disabled={view.scale >= MAX_SCALE} data-testid={`${kind}-zoom-in`}>+</button>
          <button ref={close} type="button" className={styles.toolBtn} aria-label={t('common.close')}
            onClick={onClose} data-testid={`${kind}-lightbox-close`}><IconX size={20} /></button>
        </div>
      </div>
      <div ref={stage} className={styles.stage} data-dragging={dragging || undefined}
        onPointerDown={down} onPointerMove={track} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}>
        <div ref={canvas} className={styles.canvas} style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})` }}>
          {children}
        </div>
      </div>
      {gallery && (
        <div className={styles.pages} data-toast-floor>
          <button type="button" className={styles.toolBtn} aria-label={t('chat.previousImage')}
            onClick={() => gallery.step(-1)} data-testid="media-previous"><IconChevronLeft size={20} /></button>
          <span role="status">{gallery.index + 1} / {gallery.count}</span>
          <button type="button" className={styles.toolBtn} aria-label={t('chat.nextImage')}
            onClick={() => gallery.step(1)} data-testid="media-next"><IconChevronRight size={20} /></button>
        </div>
      )}
    </div>,
    document.body,
  );
}
