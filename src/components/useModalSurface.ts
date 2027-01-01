import { useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject, type SyntheticEvent } from 'react';
import { containDialogScroll } from '../lib/dialogScroll';
import { withMod } from '../lib/shortcut';

/** Where the focus goes when the control that opened the surface is gone or disabled. */
export type FocusFallback = RefObject<HTMLElement | null> | (() => HTMLElement | null);

type ModalSurface = {
  open: boolean;
  suspended?: boolean;
  closeDisabled?: boolean;
  restoreFocus?: boolean;
  fallbackFocus?: FocusFallback;
  onClose: () => void;
  onEscape?: () => void;
};

/** Gives the focus to `target` and reports whether it took it: a removed, disabled or hidden control does not. */
function takeFocus(target: HTMLElement | null | undefined): boolean {
  if (!target?.isConnected) return false;
  target.focus({ preventScroll: true });
  return document.activeElement === target;
}

/**
 * What a modal `<dialog>` has in common, whether it stands in the middle (`GuideDialog`) or at the
 * edge (`SidePanel`): showing it, keeping the wheel inside, Escape, the close protection, Mod+S and
 * the way back of the focus.
 */
export function useModalSurface({ open, suspended = false, closeDisabled = false, restoreFocus = true, fallbackFocus, onClose, onEscape }: ModalSurface) {
  const dialog = useRef<HTMLDialogElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const resumed = useRef(false);
  const stepsAside = useRef(false); stepsAside.current = open && suspended;
  const shouldRestoreFocus = useRef(restoreFocus); shouldRestoreFocus.current = restoreFocus;
  const fallback = useRef(fallbackFocus); fallback.current = fallbackFocus;

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open) returnFocus.current = null;
    if (!element || !open || suspended) { if (element?.open) element.close(); return; }
    if (!element.open) {
      // One that steps aside with its page comes back to the same opener.
      resumed.current = !!returnFocus.current;
      returnFocus.current ??= document.activeElement instanceof HTMLElement ? document.activeElement : null;
      element.showModal();
      // showModal focuses the first control, which is the close button; parking focus
      // on the sheet keeps a ring off that button until the keyboard actually moves.
      if (document.activeElement instanceof HTMLElement && document.activeElement.hasAttribute('data-modal-chrome')) element.focus({ preventScroll: true });
    }
    const release = containDialogScroll(element);
    return () => {
      release();
      if (element.open) element.close();
      const target = returnFocus.current;
      // The browser gives the focus to what had it at the last showing: after stepping aside that is the way back to the page.
      const landed = resumed.current && !stepsAside.current ? document.activeElement : null;
      if (!stepsAside.current) returnFocus.current = null;
      requestAnimationFrame(() => {
        // Transferring a draft may already have moved the caret to its new field.
        if (!shouldRestoreFocus.current || dialog.current?.open || (document.activeElement !== document.body && (!landed || document.activeElement !== landed))) return;
        if (target !== document.body && takeFocus(target)) return;
        const next = fallback.current;
        takeFocus(typeof next === 'function' ? next() : next?.current);
      });
    };
  }, [open, suspended]);

  useLayoutEffect(() => {
    if (!open || suspended || !closeDisabled) return;
    const preventClose = (event: KeyboardEvent) => {
      const element = dialog.current;
      // Disabling the focused control can leave focus on body. Catch Escape
      // there too: repeated native cancel events can become non-cancelable.
      if (event.key === 'Escape' && element?.open && (event.target === document.body || element.contains(event.target as Node))) {
        event.preventDefault(); event.stopPropagation();
      }
    };
    document.addEventListener('keydown', preventClose, true);
    return () => document.removeEventListener('keydown', preventClose, true);
  }, [open, suspended, closeDisabled]);

  return {
    ref: dialog,
    tabIndex: -1,
    onCancel: (event: SyntheticEvent) => {
      event.preventDefault(); event.stopPropagation();
      if (!closeDisabled) (onEscape ?? onClose)();
    },
    onKeyDown: (event: ReactKeyboardEvent) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        // Chromium lets a page refuse only one native cancel for each click, and then closes the dialog
        // behind its back. So the key is answered here; `onCancel` is left for a focus outside of it.
        if (event.defaultPrevented) return;
        event.preventDefault();
        if (!closeDisabled && !event.repeat) (onEscape ?? onClose)();
        return;
      }
      if (!withMod(event) || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      if (!event.repeat) dialog.current?.querySelector<HTMLButtonElement>('[data-dialog-save]:not(:disabled)')?.click();
    },
  };
}
