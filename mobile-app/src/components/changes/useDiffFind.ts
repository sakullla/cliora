import { useEffect, useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import type { NumberedDiffRow } from '@cliora/lib/textDiff';
import { BACK_PRIORITY, useBackHandler } from '../../lib/backNavigation';

/** Only lines that can be read on this page count. Repeating a word in a line does not add a step. */
export function useDiffFind(rows: readonly NumberedDiffRow[], scroller: RefObject<HTMLElement | null>) {
  const [query, setQuery] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const [step, setStep] = useState(0);
  const term = query?.trim() ?? '';
  const open = query !== null;
  const matches = useMemo(() => {
    const indexes: number[] = [];
    if (term) {
      const needle = term.toLowerCase();
      rows.forEach((row, i) => {
        if (row.kind !== 'skip' && row.text.toLowerCase().includes(needle)) indexes.push(i);
      });
    }
    return { indexes, set: new Set(indexes) };
  }, [rows, term]);
  const total = matches.indexes.length;
  const active = Math.min(cursor, total - 1);
  const index = matches.indexes[active];
  const change = (value: string | null) => {
    setQuery(value);
    setCursor(0);
  };
  const close = () => change(null);
  const move = (delta: 1 | -1) => {
    if (!total) return;
    setCursor((active + delta + total) % total);
    setStep(value => value + 1);
  };
  const show = () => {
    const selection = window.getSelection();
    const text = selection?.anchorNode && scroller.current?.contains(selection.anchorNode)
      ? selection.toString().trim() : '';
    change(text && !text.includes('\n') && text.length <= 240 ? text : '');
  };

  useBackHandler(BACK_PRIORITY.SESSION_OVERLAY, open, () => {
    close();
    return true;
  }, { swipeBack: true, id: 'changes-find' });

  useEffect(() => {
    if (!rows.length && !open) return;
    const onKey = (event: KeyboardEvent) => {
      const panel = scroller.current?.parentElement;
      if (!panel || event.isComposing || event.defaultPrevented || event.keyCode === 229 || document.querySelector('[aria-modal="true"]')) return;
      // A tablet can show chat and changes at once. The pane with focus owns the shortcut.
      if (event.target instanceof Node && event.target !== document.body && !panel.contains(event.target)) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        if (!open) show();
        else panel.querySelector<HTMLInputElement>('input[type="search"]')?.select();
      } else if (open && event.key === 'F3' && !(event.target instanceof HTMLInputElement)) {
        event.preventDefault();
        move(event.shiftKey ? -1 : 1);
      } else if (open && event.key === 'Escape' && !(event.target instanceof HTMLInputElement)) {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  useLayoutEffect(() => {
    const area = scroller.current;
    if (!area || index === undefined) return;
    const reveal = () => {
      const hit = area.querySelector<HTMLElement>(`[data-row="${index}"] mark`);
      if (!hit) return;
      const box = hit.getClientRects()[0] ?? hit.getBoundingClientRect();
      const frame = area.getBoundingClientRect();
      area.scrollTop += box.top - frame.top - (area.clientHeight - box.height) / 2;
      if (area.scrollWidth > area.clientWidth) {
        area.scrollLeft += box.left - frame.left - Math.max(0, (area.clientWidth - box.width) / 2);
      }
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(area);
    return () => observer.disconnect();
  }, [index, scroller, step, term]);

  return { open, show, close, term, matched: matches.set, index, bar: {
    query: query ?? '', current: active + 1, total, onQuery: change, onStep: move, onClose: close,
  } };
}
