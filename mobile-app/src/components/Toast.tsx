import { useLayoutEffect, useRef } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { IconX } from './Icons';
import styles from './Toast.module.css';

export type ToastMessage = {
  text: string;
  action?: { label: string; run: () => unknown };
  /** Stays long enough to be read and can be closed. */
  lasting: boolean;
};

/** The space between the message and what is below it, `--space-2`. */
const GAP = 8;
/** What stays visible of a page above the message, and the height a message has in any case: three lines. */
const PAGE_LEFT = 72;
const MIN_HEIGHT = 84;
/** Longer lines are hard to read beside the wide list. */
const MAX_WIDTH = 560;

/** Where an element is laid out, without the movement of its opening animation. */
const layoutTop = (el: HTMLElement) => (el.offsetParent?.getBoundingClientRect().top ?? 0) + el.offsetTop;

/**
 * Keeps the message inside the part of the page that scrolls (`data-toast-room`), so that it can never lie on what
 * is below or beside it: a request with its buttons, the message box, the button at the bottom. It follows the
 * height of these and the keyboard. An open sheet or menu (`data-toast-floor`) lifts it further.
 * The room gets `--toast-space`, the height that is taken, and moves its own content out of the way with it.
 */
function followRoom(toast: HTMLElement) {
  const shell = toast.offsetParent as HTMLElement;
  let room: HTMLElement | null = null;

  const place = () => {
    const rooms = [...shell.querySelectorAll<HTMLElement>('[data-toast-room]')]
      .filter((el) => el.offsetWidth > 0 && getComputedStyle(el).visibility !== 'hidden');
    // Beside the list and beside the changes the widest one is the page itself.
    const next = rooms.reduce<HTMLElement | null>((best, el) => (best && best.offsetWidth >= el.offsetWidth ? best : el), null);
    if (next !== room) {
      if (room) {
        sizes.unobserve(room);
        room.style.removeProperty('--toast-space');
      }
      room = next;
      if (room) sizes.observe(room);
    }
    const frame = shell.getBoundingClientRect();
    const box = (room ?? shell).getBoundingClientRect();
    const bottom = room ? box.bottom + parseFloat(getComputedStyle(room).marginBottom) : box.bottom;
    const full = bottom - box.top;
    toast.style.left = `${box.left + box.width / 2 - frame.left}px`;
    toast.style.maxWidth = `${Math.min(box.width - 4 * GAP, MAX_WIDTH)}px`;
    const settle = (floor: number) => {
      const top = room && floor === bottom ? Math.max(full - PAGE_LEFT, MIN_HEIGHT) : MIN_HEIGHT;
      toast.style.setProperty('--toast-max', `${top}px`);
      const highest = frame.bottom - frame.top - toast.offsetHeight - 2 * GAP;
      toast.style.setProperty('--toast-floor', `${Math.max(0, Math.min(frame.bottom - floor, highest))}px`);
      return toast.getBoundingClientRect();
    };
    let own = settle(bottom);
    const space = Math.min(bottom - own.top + GAP, full - PAGE_LEFT);
    let floor = bottom;
    for (const el of document.querySelectorAll<HTMLElement>('[data-toast-floor]')) {
      const { left, right, bottom: end } = el.getBoundingClientRect();
      const top = layoutTop(el);
      if (left < own.right && right > own.left && end > own.top && top < floor) floor = top;
    }
    if (floor < bottom) own = settle(floor);
    room?.style.setProperty('--toast-space', `${floor < bottom ? 0 : Math.max(0, space)}px`);
  };

  const sizes = new ResizeObserver(place);
  const tree = new MutationObserver(place);
  sizes.observe(shell);
  // `aria-hidden` moves when the changes cover the conversation.
  tree.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-hidden'] });
  place();
  return () => {
    sizes.disconnect();
    tree.disconnect();
    room?.style.removeProperty('--toast-space');
  };
}

/** One message about something that is no longer on the screen. */
export function Toast({ message, onClose }: { message: ToastMessage; onClose: () => void }) {
  const { t } = useMobileI18n();
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => followRoom(ref.current!), [message]);
  const { text, action, lasting } = message;
  return (
    <div ref={ref} className={`${styles.toast} ${lasting ? styles.lasting : ''}`} role="status" data-testid="mobile-toast">
      <span className={styles.text}>{text}</span>
      {action && (
        <button
          type="button"
          className={styles.action}
          onClick={() => {
            onClose();
            void action.run();
          }}
          data-testid="mobile-toast-action"
        >
          {action.label}
        </button>
      )}
      {lasting && (
        <button type="button" className={styles.close} onClick={onClose} aria-label={t('common.close')} data-testid="mobile-toast-close">
          <IconX size={18} />
        </button>
      )}
    </div>
  );
}
