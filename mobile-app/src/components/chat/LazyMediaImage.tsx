import { useEffect, useRef, useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { remoteRpc } from '../../lib/mobileClient';
import styles from './LazyMediaImage.module.css';

export type MediaPreviewPayload = {
  mimeType: string;
  dataBase64: string;
  alt: string;
};

const MAX_MEDIA_CACHE_ENTRIES = 60;

// Pictures that were loaded once, for rows that leave and enter the list again.
const mediaBlobCache = new Map<string, { mimeType: string; dataBase64: string }>();

function getCachedMedia(key: string) {
  const hit = mediaBlobCache.get(key);
  if (!hit) return null;
  mediaBlobCache.delete(key);
  mediaBlobCache.set(key, hit);
  return hit;
}

function setCachedMedia(key: string, value: { mimeType: string; dataBase64: string }) {
  if (mediaBlobCache.has(key)) mediaBlobCache.delete(key);
  mediaBlobCache.set(key, value);
  if (mediaBlobCache.size > MAX_MEDIA_CACHE_ENTRIES) {
    const oldest = mediaBlobCache.keys().next().value;
    if (oldest !== undefined) mediaBlobCache.delete(oldest);
  }
}

/** Loads a picture of the conversation when it comes near the view. */
export function LazyMediaImage({
  hostId,
  sessionId,
  mediaId,
  mimeType,
  available = true,
  reason,
  alt,
  onPreview,
}: {
  hostId: string | null;
  sessionId: string;
  mediaId: string;
  mimeType?: string;
  available?: boolean;
  reason?: string | null;
  alt?: string;
  onPreview?: (payload: MediaPreviewPayload) => void;
}) {
  const { t } = useMobileI18n();
  const cacheKey = `${hostId || 'default'}\0${sessionId}\0${mediaId}`;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === 'undefined' || Boolean(getCachedMedia(cacheKey)),
  );
  const [blob, setBlob] = useState<{ mimeType: string; dataBase64: string } | null>(() =>
    getCachedMedia(cacheKey),
  );
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    const cached = getCachedMedia(cacheKey);
    setBlob(cached);
    setFailed(false);
    if (cached) {
      setInView(true);
    }
  }, [cacheKey]);

  useEffect(() => {
    if (inView || !available) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [inView, available]);

  useEffect(() => {
    if (!available || !inView || blob || failed) return;
    let cancelled = false;
    setLoading(true);
    setFailed(false);
    remoteRpc
      .acpGetMedia(sessionId, mediaId, hostId)
      .then((res) => {
        if (cancelled) return;
        const resolved = {
          mimeType: res.mime_type || mimeType || 'image/png',
          dataBase64: res.data_base64,
        };
        setCachedMedia(cacheKey, resolved);
        setBlob(resolved);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [available, inView, blob, failed, sessionId, mediaId, hostId, mimeType, cacheKey, retryTick]);

  if (!available) {
    return (
      <div className={styles.mediaFallback} data-testid={`media-unavailable-${mediaId}`}>
        <span>{t('acp.media.unavailable', { reason: reason || t('chat.mediaGone') })}</span>
      </div>
    );
  }

  return (
    <div ref={containerRef} className={styles.mediaCard} data-testid={`media-card-${mediaId}`}>
      {blob ? (
        <button
          type="button"
          className={styles.mediaThumbBtn}
          onClick={() =>
            onPreview?.({
              mimeType: blob.mimeType,
              dataBase64: blob.dataBase64,
              alt: alt || t('chat.mediaPreviewTitle'),
            })
          }
          aria-label={t('acp.media.viewFull')}
          data-testid={`media-thumb-${mediaId}`}
        >
          <img
            src={`data:${blob.mimeType};base64,${blob.dataBase64}`}
            alt={alt || t('chat.mediaPreviewTitle')}
            className={styles.mediaImg}
            loading="lazy"
            onError={() => {
              mediaBlobCache.delete(cacheKey);
              setBlob(null);
              setFailed(true);
            }}
          />
        </button>
      ) : failed ? (
        <div className={styles.mediaFallback} data-testid={`media-failed-${mediaId}`}>
          <span>{t('chat.mediaFailed')}</span>
          <button
            type="button"
            className={styles.mediaRetryBtn}
            onClick={() => {
              setFailed(false);
              setInView(true);
              setRetryTick((n) => n + 1);
            }}
            data-testid={`media-retry-${mediaId}`}
          >
            {t('common.retry')}
          </button>
        </div>
      ) : (
        <div className={styles.mediaLoading} data-testid={`media-loading-${mediaId}`}>
          <span>{loading ? t('chat.mediaLoading') : t('acp.media.loadImage')}</span>
        </div>
      )}
    </div>
  );
}
