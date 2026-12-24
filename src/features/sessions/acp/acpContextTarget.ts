import { useCallback, useRef } from 'react';

/** The parts of a conversation a right-click can name (ADR-6). */
export type AcpContextKind = 'code' | 'tool' | 'terminal' | 'path' | 'agent' | 'message';

/**
 * What one part of a conversation offers its context menu, read when the menu opens.
 * Every entry is optional: an action the part cannot take now is absent, and the menu
 * leaves it out instead of listing something that fails after the click.
 */
export type AcpContextActions = {
  kind: AcpContextKind;
  /** The code, the message or the dispatch text, exactly as the copy button copies it. */
  text?: string;
  /** The command a tool call or a terminal ran. */
  command?: string;
  /** What the command printed (already cleaned of terminal control sequences). */
  output?: string;
  /** Wrap state, present while the part can switch it. */
  wrap?: { on: boolean; toggle: () => void };
  /** Fold state, present while the part has something to open or close. */
  open?: { on: boolean; toggle: () => void };
  /** Stops a running terminal the host or the agent lets this view stop. */
  stop?: () => void;
  /** A file the part names, whole. */
  path?: string;
  /** Opens `path` outside Cliora; absent when the path may not be opened from here. */
  openPath?: () => void;
  /** The full session id an agent dispatch belongs to. */
  id?: string;
};

const targets = new WeakMap<Element, () => AcpContextActions>();

/** The DOM mark a context target carries; `closest()` finds the innermost one. */
export const ACP_CONTEXT_SELECTOR = '[data-acp-ctx]';

/**
 * Registers the element it is attached to as a context target. `read` is called only
 * when a menu opens, so the actions always reflect the part's latest state; the element
 * also needs `data-acp-ctx` for the menu to find it.
 */
export function useAcpContextTarget<T extends Element>(read: () => AcpContextActions) {
  const latest = useRef(read);
  latest.current = read;
  return useCallback((node: T | null) => {
    if (!node) return undefined;
    targets.set(node, () => latest.current());
    return () => { targets.delete(node); };
  }, []);
}

/** The innermost registered part around `from`, or null outside any (the generic menu). */
export function readAcpContextTarget(from: Element | null | undefined): AcpContextActions | null {
  let node = from?.closest(ACP_CONTEXT_SELECTOR) ?? null;
  while (node) {
    const read = targets.get(node);
    if (read) return read();
    node = node.parentElement?.closest(ACP_CONTEXT_SELECTOR) ?? null;
  }
  return null;
}
