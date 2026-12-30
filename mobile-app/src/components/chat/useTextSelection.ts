import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

/** Text that is selected in the conversation (`timeline`) or in the details of a step (`step`). */
export type TextSelection = {
  text: string;
  area: 'timeline' | 'step';
  /** The rows of the conversation it lies in. */
  keys: readonly string[];
  /** It lies in a reply, code or output. Own messages are only kept in place. */
  quotable: boolean;
};

let current: TextSelection | null = null;

const elementOf = (node: Node) => (node instanceof Element ? node : node.parentElement);
const areaOf = (node: Node) => elementOf(node)?.closest<HTMLElement>('[data-selection-area]') ?? null;

/**
 * Reads the document itself, also while React renders: an update that arrives together with the selection must
 * already find it. Returns the same object as long as nothing changed.
 */
function read(): TextSelection | null {
  const selection = window.getSelection();
  let next: TextSelection | null = null;
  if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    // A triple tap on the last line can end behind the conversation.
    const area = areaOf(range.commonAncestorContainer) ?? areaOf(range.startContainer);
    const text = area ? selection.toString() : '';
    if (area && text.trim()) {
      next = {
        text,
        area: area.dataset.selectionArea as TextSelection['area'],
        keys: [...area.querySelectorAll<HTMLElement>('[data-segment-key]')]
          .filter((row) => range.intersectsNode(row)).map((row) => row.dataset.segmentKey!),
        quotable: [range.startContainer, range.endContainer]
          .some((node) => Boolean(elementOf(node)?.closest('[data-quotable]'))),
      };
    }
  }
  if (!next || !current || next.text !== current.text || next.area !== current.area
    || next.quotable !== current.quotable || next.keys.join('\0') !== current.keys.join('\0')) current = next;
  return current;
}

function subscribe(listener: () => void) {
  document.addEventListener('selectionchange', listener);
  return () => document.removeEventListener('selectionchange', listener);
}

export const useTextSelection = (): TextSelection | null => useSyncExternalStore(subscribe, read);

/** Runs `change` now, or once no text inside of `node` is selected any more. Returns what cancels it. */
export function whenUnselected(node: Node | null, change: () => void): () => void {
  const selected = () => {
    const selection = window.getSelection();
    return Boolean(node && selection && !selection.isCollapsed && selection.rangeCount > 0
      && selection.getRangeAt(0).intersectsNode(node));
  };
  if (!selected()) {
    change();
    return () => {};
  }
  const stop = subscribe(() => {
    if (selected()) return;
    stop();
    change();
  });
  return stop;
}

/**
 * A touch on a button can end the selection before the button hears of the tap. From the touch on, the actions keep
 * what was selected then.
 */
export function useSelectionActions(selection: TextSelection | null) {
  const [pressed, setPressed] = useState<TextSelection | null>(null);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const press = useCallback((shown: TextSelection) => {
    window.clearTimeout(timer.current);
    setPressed(shown);
    // The click follows the touch at once. Without one the finger was moved away.
    const release = () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      timer.current = window.setTimeout(() => setPressed(null), 400);
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
  }, []);
  const done = useCallback(() => {
    window.clearTimeout(timer.current);
    setPressed(null);
    window.getSelection()?.removeAllRanges();
  }, []);
  const shown = pressed ?? selection;
  return { shown: shown?.quotable ? shown : null, press, done };
}
