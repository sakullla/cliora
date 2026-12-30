import { useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import { DENSITY_METRICS, useInterfaceDensity } from '../lib/interfaceDensity';
import { rowWindow } from '../lib/rowWindow';
import type { CommandItem } from './CommandPalette';

const windowThreshold = 80;
const overscan = 6;

/** Browse the full library without mounting thousands of options. A group label
 * belongs to its first row. The active descendant stays in the DOM even when
 * the user scrolls away from it or jumps to the last result with End. */
export function useCommandRows(list: RefObject<HTMLDivElement | null>, items: CommandItem[], active: number, open: boolean) {
  const { density } = useInterfaceDensity();
  const windowed = open && items.length > windowThreshold;
  const [viewport, setViewport] = useState({ top: 0, height: 0 });
  useLayoutEffect(() => {
    const node = list.current;
    if (!windowed || !node) return;
    const measure = () => {
      const top = node.scrollTop;
      const height = node.clientHeight;
      setViewport(previous => previous.top === top && previous.height === height ? previous : { top, height });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    node.addEventListener('scroll', measure, { passive: true });
    measure();
    return () => {
      observer.disconnect();
      node.removeEventListener('scroll', measure);
    };
  }, [windowed, list]);

  const layout = useMemo(() => {
    if (!windowed) return null;
    const metrics = DENSITY_METRICS[density];
    let total = 0;
    const offsets = items.map((item, index) => {
      const top = total;
      if (items[index - 1]?.group !== item.group) total += metrics.rowCompact;
      total += item.subtitle ? metrics.rowTwoLine : metrics.row;
      return top;
    });
    return { offsets, total };
  }, [items, windowed, density]);

  if (!layout) return { indices: items.map((_, index) => index), layout };
  const { start, end } = rowWindow(layout.offsets, viewport.top, viewport.height, overscan);
  const indices = Array.from({ length: end - start }, (_, offset) => start + offset);
  if (active >= 0 && active < start) indices.unshift(active);
  if (active < items.length && active >= end) indices.push(active);
  return { indices, layout };
}
