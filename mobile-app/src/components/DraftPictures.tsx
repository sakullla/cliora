import { useLayoutEffect, useRef, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { formatCompactImageSize } from '../lib/imageAttachmentCompressor';
import type { DraftFile } from '../models/draftFiles';
import type { DraftImage } from '../models/draftPictures';
import { MediaLightbox } from './chat/MediaLightbox';
import { IconRefresh, IconX } from './Icons';
import styles from './DraftPictures.module.css';

type Props = {
  images: readonly DraftImage[];
  disabled: boolean;
  onRemove: (id: string) => void;
  files?: readonly DraftFile[];
  onRemoveFile?: (id: string) => void;
  onRetryFile?: (id: string) => void;
  launch?: boolean;
};

const NO_FILES: readonly DraftFile[] = [];

/** A thumbnail always opens the picture. Only the separate, full-size close control removes it. */
export function DraftPictures({
  images, disabled, onRemove, files = NO_FILES, onRemoveFile, onRetryFile, launch = false,
}: Props) {
  const { t } = useMobileI18n();
  const [selected, setSelected] = useState<string | null>(null);
  const index = images.findIndex(item => item.id === selected);
  const image = images[index];
  const list = useRef<HTMLDivElement>(null);
  const count = images.length + files.length;
  const previous = useRef(count);
  useLayoutEffect(() => {
    if (list.current && count > previous.current) list.current.scrollLeft = list.current.scrollWidth;
    previous.current = count;
  }, [count]);
  // A file that failed keeps the message from being sent, so it comes into view.
  const failed = files.find((file) => file.state === 'failed')?.id;
  useLayoutEffect(() => {
    const strip = list.current;
    const item = failed && strip?.querySelector(`[data-file="${failed}"]`);
    if (!strip || !item) return;
    const box = item.getBoundingClientRect();
    const view = strip.getBoundingClientRect();
    if (box.left < view.left || box.right > view.right) strip.scrollLeft += box.left - view.left;
  }, [failed]);

  if (count === 0) return null;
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
        {files.map((file, i) => (
          <FileItem key={file.id} file={file} index={i} disabled={disabled}
            onRemove={() => onRemoveFile?.(file.id)} onRetry={() => onRetryFile?.(file.id)} />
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

/** A file with how far it has come. Cancelling and trying again concern this file only. */
function FileItem({ file, index, disabled, onRemove, onRetry }: {
  file: DraftFile; index: number; disabled: boolean; onRemove: () => void; onRetry: () => void;
}) {
  const { t } = useMobileI18n();
  const size = formatCompactImageSize(file.size);
  const percent = Math.floor((file.received / file.size) * 100);
  const busy = file.state === 'waiting' || file.state === 'uploading';
  return (
    <div className={styles.item} data-kind="file" data-file={file.id} data-state={file.state} data-testid={`draft-file-${index}`}>
      <div className={styles.file}>
        <span className={styles.fileName} title={file.name}>{file.name}</span>
        {file.state === 'failed' ? (
          <span className={styles.fileProblem} role="alert">{t(`chat.file.problem.${file.problem ?? 'failed'}`)}</span>
        ) : (
          <span className={styles.fileNote}>
            {file.state === 'ready' ? size
              : file.state === 'waiting' ? t('chat.file.waiting', { size }) : t('chat.file.uploading', { percent, size })}
          </span>
        )}
        {busy && (
          <span className={styles.progress} role="progressbar" aria-label={t('chat.file.progress', { name: file.name })}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <span style={{ width: `${percent}%` }} />
          </span>
        )}
      </div>
      {file.state === 'failed' && (
        <button type="button" className={styles.remove} disabled={disabled} onClick={onRetry}
          aria-label={t('chat.file.retry', { name: file.name })} data-testid={`draft-file-retry-${index}`}>
          <IconRefresh size={18} />
        </button>
      )}
      <button type="button" className={styles.remove} disabled={disabled} onClick={onRemove}
        aria-label={t(busy ? 'chat.file.cancel' : 'chat.file.remove', { name: file.name })}
        data-testid={`draft-file-remove-${index}`}>
        <IconX size={18} />
      </button>
    </div>
  );
}
