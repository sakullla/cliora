import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { listboxPlacement } from './composerModel';

export type ComposerAnchor = Pick<DOMRect, 'top' | 'bottom' | 'left' | 'width'>;
type PopoverBox = { left: number; width: number; maxHeight: number; top?: number; bottom?: number };

/** Fixed panels use viewport coordinates but must stay in their own conversation,
 *  clear of the title bar, adjacent terminals and the Inspector. An upward-opening
 *  panel keeps its bottom edge on the button when filtering shortens the list. */
export function useComposerPopover(
  open: boolean,
  panel: RefObject<HTMLElement | null>,
  anchor: () => ComposerAnchor | null | undefined,
  width: number,
  height: number,
  align: 'start' | 'end' = 'start',
  preferAbove = false,
) {
  const [box, setBox] = useState<PopoverBox>();
  const readAnchor = useRef(anchor);
  readAnchor.current = anchor;
  useLayoutEffect(() => {
    const node = panel.current;
    const pane = node?.closest<HTMLElement>('[data-acp-main]');
    if (!open || !node || !pane) {
      setBox(undefined);
      return;
    }
    const place = () => {
      const rect = readAnchor.current();
      const bounds = pane.getBoundingClientRect();
      if (!rect || !bounds.width || !bounds.height) return;
      const gap = 8;
      const left = Math.max(0, bounds.left);
      const top = Math.max(0, bounds.top);
      const preferred = Math.max(rect.width, width);
      const placement = listboxPlacement({
        anchor: {
          left: rect.left - left + (align === 'end' ? rect.width - preferred : 0),
          top: rect.top - top,
          bottom: rect.bottom - top,
        },
        popup: { width: preferred, height },
        viewport: {
          width: Math.min(window.innerWidth, bounds.right) - left,
          height: Math.min(window.innerHeight, bounds.bottom) - top,
        },
        gap,
        minHeight: 0,
        preferAbove,
      });
      const next: PopoverBox = {
        left: placement.left + left,
        width: placement.width,
        maxHeight: placement.maxHeight,
        ...(placement.placement === 'above'
          ? { bottom: window.innerHeight - rect.top + gap }
          : { top: placement.top + top }),
      };
      setBox(current => current && current.left === next.left && current.width === next.width
        && current.top === next.top && current.bottom === next.bottom && current.maxHeight === next.maxHeight
        ? current : next);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && node.contains(event.target)) return;
      place();
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(pane);
    observer.observe(node);
    const card = node.closest('[data-acp-composer-card]');
    if (card) observer.observe(card);
    const actions = node.closest('[data-acp-actions-row]');
    if (actions) observer.observe(actions);
    const dock = node.closest('[data-acp-bottom-dock]');
    if (dock) observer.observe(dock);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, panel, width, height, align, preferAbove]);
  return box;
}
