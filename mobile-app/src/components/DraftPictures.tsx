import { useLayoutEffect, useRef, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { formatCompactImageSize } from '../lib/imageAttachmentCompressor';
import type { DraftImage } from '../models/draftPictures';
import { MediaLightbox } from './chat/MediaLightbox';
import { IconX } from './Icons';
import styles from './DraftPictures.module.css';

type Props = {
  images: readonly DraftImage[];
  disabled: boolean;
  onRemove: (id: string) => void;
  launch?: boolean;
};

/** A thumbnail always opens the picture. Only the separate, full-size close control removes it. */
export function DraftPictures({ images, disabled, onRemove, launch = false }: Props) {
  const { t } = useMobileI18n();
  const [selected, setSelected] = useState<string | null>(null);
  const index = images.findIndex(item => item.id === selected);
  const image = images[index];
  const list = useRef<HTMLDivElement>(null);
  const previous = useRef(images.length);
  useLayoutEffect(() => {
    if (list.current && images.length > previous.current) list.current.scrollLeft = list.current.scrollWidth;
    previous.current = images.length;
  }, [images.length]);

  if (images.length === 0) return null;
  return (
    <>
      <div ref={list} className={styles.list} data-launch={launch || undefined} data-swipe-back-ignore="true"
        data-testid={launch ? 'new-chat-attachment-list' : 'composer-image-strip'}>
        {images.map((item, i) => (
          <div className={styles.item} key={item.id}>
            <button
              type="button"
              className={styles.preview}
              onClick={() => setSelected(item.id)}
              aria-label={t('chat.previewAttachment', { name: item.name })}
              data-testid={launch ? `new-chat-attachment-preview-${i}` : `composer-image-preview-${item.id}`}
            >
              <img alt={item.name} src={`data:${item.mimeType};base64,${item.dataBase64}`} draggable={false} />
              {images.length === 1 && (
                <span className={styles.caption}>
                  <span>{item.name}</span>
                  <span>{formatCompactImageSize(item.size)}</span>
                </span>
              )}
            </button>
            <button
              type="button"
              className={styles.remove}
              aria-label={t('chat.removeImage', { name: item.name })}
              disabled={disabled}
              onClick={() => onRemove(item.id)}
              data-testid={launch ? `new-chat-attachment-remove-${i}` : `composer-image-remove-${item.id}`}
            >
              <IconX size={18} />
            </button>
          </div>
        ))}
      </div>
      {image && (
        <MediaLightbox
          media={{ mimeType: image.mimeType, dataBase64: image.dataBase64, alt: image.name }}
          onClose={() => setSelected(null)}
          gallery={images.length > 1 ? {
            index,
            count: images.length,
            step: delta => setSelected(images[(index + delta + images.length) % images.length].id),
          } : undefined}
        />
      )}
    </>
  );
}
