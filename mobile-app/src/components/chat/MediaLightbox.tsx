import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../../lib/backNavigation';
import { IconX } from '../Icons';
import type { MediaPreviewPayload } from './LazyMediaImage';
import styles from './MediaLightbox.module.css';

/** One picture over the whole screen. A tap, Back and Escape close it. */
export function MediaLightbox({ media, onClose }: { media: MediaPreviewPayload; onClose: () => void }) {
  const { t } = useMobileI18n();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useBackHandler(BACK_PRIORITY.LIGHTBOX, true, () => {
    onCloseRef.current();
    return true;
  }, { id: 'media-lightbox' });

  useEffect(() => {
    const before = document.activeElement;
    closeRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(
    <div
      className={styles.overlay}
      role="dialog"
      aria-modal="true"
      aria-label={t('chat.mediaPreviewTitle')}
      onClick={onClose}
      data-testid="media-lightbox"
    >
      <img src={`data:${media.mimeType};base64,${media.dataBase64}`} alt={media.alt} className={styles.image} />
      <button
        ref={closeRef}
        type="button"
        className={styles.close}
        onClick={onClose}
        aria-label={t('common.close')}
        data-testid="media-lightbox-close"
      >
        <IconX size={22} />
      </button>
    </div>,
    document.body,
  );
}
