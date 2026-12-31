import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { Terminal } from '@xterm/xterm';
import { computeScrollbarScrollLine, computeScrollbarThumb, type ScrollbarMatchMark } from './terminalSearch';
import styles from './SessionWorkbench.module.css';

export function TerminalScrollbar({ terminal, viewport, marks, onUserScroll }: {
  terminal: Terminal | null;
  viewport: HTMLElement | null;
  marks?: ScrollbarMatchMark[];
  onUserScroll?: () => void;
}) {
  const { t } = useTranslation();
  const trackRef = useRef<HTMLDivElement>(null);
  const dragPointer = useRef<number | null>(null);
  const grabOffsetRef = useRef<number>(0);
  const [dragging, setDragging] = useState(false);
  const [measuredTrackHeight, setMeasuredTrackHeight] = useState(0);

  // A pane that comes back from display:none has no height yet while React renders it, and an idle
  // terminal gives no other reason to render again: the layout itself has to bring the bar back.
  const [, setLaidOut] = useState(false);
  useLayoutEffect(() => {
    if (!viewport) return;
    const sync = () => setLaidOut(viewport.clientHeight > 0);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [viewport]);

  const visible = !!terminal && !!viewport && terminal.buffer.active.type === 'normal'
    && terminal.buffer.active.baseY >= 1 && viewport.clientHeight > 0;

  useLayoutEffect(() => {
    const node = trackRef.current;
    if (!visible || !node) return;
    const sync = () => {
      const next = node.clientHeight;
      if (next > 0) setMeasuredTrackHeight((prev) => (prev === next ? prev : next));
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible, viewport]);

  if (!visible || !terminal || !viewport) return null;
  const total = terminal.buffer.active.baseY;
  const trackHeight = measuredTrackHeight > 0 ? measuredTrackHeight : viewport.clientHeight;
  const { ratio, thumbHeight, thumbTop } = computeScrollbarThumb({
    trackHeight,
    rows: terminal.rows,
    baseY: total,
    viewportY: terminal.buffer.active.viewportY,
  });

  function scrollAt(clientY: number, track: HTMLElement) {
    if (!viewport || !terminal) return;
    const rect = track.getBoundingClientRect();
    const liveTrackHeight = rect.height || trackHeight;
    const liveThumb = computeScrollbarThumb({
      trackHeight: liveTrackHeight,
      rows: terminal.rows,
      baseY: total,
      viewportY: terminal.buffer.active.viewportY,
    });
    const nextRow = computeScrollbarScrollLine({
      clientY,
      trackTop: rect.top,
      trackHeight: liveTrackHeight,
      thumbHeight: liveThumb.thumbHeight,
      grabOffsetY: grabOffsetRef.current,
      total,
    });
    // Scroll the buffer by row. Setting scrollTop to the host's max lands past
    // the last row and the redraw paints the previous frame over the new one.
    terminal.scrollToLine(nextRow);
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !terminal) return;
    onUserScroll?.();
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    dragPointer.current = event.pointerId;
    setDragging(true);
    const rect = event.currentTarget.getBoundingClientRect();
    const liveTrackHeight = rect.height || trackHeight;
    const liveThumb = computeScrollbarThumb({
      trackHeight: liveTrackHeight,
      rows: terminal.rows,
      baseY: total,
      viewportY: terminal.buffer.active.viewportY,
    });
    const localY = event.clientY - rect.top;
    // Pressing inside the thumb preserves the exact grab point so dragging never jumps.
    if (localY >= liveThumb.thumbTop && localY <= liveThumb.thumbTop + liveThumb.thumbHeight) {
      grabOffsetRef.current = localY - liveThumb.thumbTop;
    } else {
      grabOffsetRef.current = liveThumb.thumbHeight / 2;
      scrollAt(event.clientY, event.currentTarget);
    }
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (dragPointer.current !== event.pointerId) return;
    event.preventDefault();
    scrollAt(event.clientY, event.currentTarget);
  }

  function onPointerEnd(event: PointerEvent<HTMLDivElement>) {
    if (dragPointer.current !== event.pointerId) return;
    event.stopPropagation();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    dragPointer.current = null;
    setDragging(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!viewport || !terminal) return;
    if (!['Home', 'End', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(event.key)) return;
    onUserScroll?.();
    if (event.key === 'Home') terminal.scrollToTop();
    else if (event.key === 'End') terminal.scrollToBottom();
    else if (event.key === 'ArrowUp') terminal.scrollLines(-1);
    else if (event.key === 'ArrowDown') terminal.scrollLines(1);
    else if (event.key === 'PageUp') terminal.scrollPages(-1);
    else terminal.scrollPages(1);
    event.preventDefault();
    event.stopPropagation();
  }

  return <div ref={trackRef} className={styles.terminalScrollTrack} role="scrollbar" aria-label={t('sessions.terminalScrollbar')} aria-controls={viewport.id || undefined} aria-orientation="vertical" aria-valuemin={0} aria-valuemax={total} aria-valuenow={Math.round(total * ratio)} tabIndex={0} data-dragging={dragging || undefined}
    onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd} onKeyDown={onKeyDown}>
    {marks?.map((mark, index) => <span key={index} className={styles.terminalScrollMark} data-terminal-scroll-mark={mark.active ? 'current' : 'other'} aria-hidden="true" style={{ top: `${Math.round(mark.ratio * 1000) / 10}%` }} />)}
    <span className={styles.terminalScrollThumb} aria-hidden="true" style={{ height: thumbHeight, transform: `translateY(${thumbTop}px)` }} />
  </div>;
}
