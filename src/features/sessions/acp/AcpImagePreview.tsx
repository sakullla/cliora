import { useCallback, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AcpCopyButton } from './AcpCopyButton';
import { GuideDialog } from '../../../components/GuideDialog';
import { Icon } from '../../../components/Icon';
import type { AcpMediaRecord } from '../../../types/acp';
import { AcpSessionContext, readAcpImages, subscribeAcpImages, type CachedImage } from './acpImageCache';
import { failAcpMedia, mediaFailure, mediaFailureMessage, useAcpMedia, type MediaFailure } from './acpMediaCache';
import { inboundMediaOf } from './acpMediaModel';
import styles from './acp.module.css';
import { errorMessage } from '../../../lib/feedback';

/** A picture glyph for an image whose data this run does not hold. */
function PictureGlyph() {
  return <svg className={styles.imageGlyph} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <circle cx="9" cy="10" r="1.6" />
    <path d="m21 16-5-5-9 9" />
  </svg>;
}

/** The pictures this run cached for one user message (empty when none). */
export function useAcpImages(messageId: string): readonly CachedImage[] {
  const sessionId = useContext(AcpSessionContext);
  const read = useCallback(() => readAcpImages(sessionId, messageId), [sessionId, messageId]);
  return useSyncExternalStore(subscribeAcpImages, read);
}

/**
 * Why a picture cannot be shown, in the reader's own words (R25). Every reason is a
 * closed-set answer from the host or from the read, never an empty frame: the
 * person learns whether the original was too large, of a format this host does not
 * hold, undecodable, or simply not part of the history that was replayed.
 */
export function mediaFailureText(t: { (key: string): string; (key: string, options: Record<string, unknown>): string }, failure: MediaFailure): string {
  const message = mediaFailureMessage(failure);
  return message.options ? t(message.key, message.options) : t(message.key);
}

/** A picture that is not shown, with the reason it is not (never a blank box). */
function ImagePlaceholder({ failure, name }: { failure: MediaFailure; name: string | null }) {
  const { t } = useTranslation();
  const reason = mediaFailureText(t, failure);
  const label = name || t('sessions.acpImageUnnamed');
  return <span
    className={styles.imagePlaceholder}
    data-acp-image-placeholder=""
    data-acp-image-reason={failure.code}
    role="img"
    aria-label={t('sessions.acpImageUnavailable', { name: label, reason })}
    title={reason}
  >
    <PictureGlyph />
    <span className={styles.imagePlaceholderName}>{label}</span>
    <span className={styles.imagePlaceholderReason}>{reason}</span>
  </span>;
}

/**
 * One picture the conversation holds by media record (R25): the real thumbnail once
 * the host hands over its bytes, and the stated reason when it cannot. The picture
 * opens at its own size; Escape closes it and focus returns to the thumbnail.
 */
export function AcpMediaThumb({ mediaId, record, name, onOpen, onReady }: {
  mediaId: string | null;
  record: AcpMediaRecord | null;
  name?: string | null;
  /** Optional parent-managed lightbox handler (enables multi-image gallery navigation). */
  onOpen?: (image: CachedImage) => void;
  /** Reports the loaded object URL back to a parent gallery so ←/→ can step across sibling images. */
  onReady?: (image: CachedImage | null) => void;
}) {
  const { t } = useTranslation();
  const sessionId = useContext(AcpSessionContext);
  const [open, setOpen] = useState(false);
  const known = mediaFailure(record);
  const view = useAcpMedia(sessionId, mediaId, !known);
  const label = name || t('sessions.acpImageUnnamed');
  const readyUrl = !known && mediaId && view?.status === 'ready' ? view.url : null;
  useEffect(() => {
    if (!onReady) return;
    onReady(readyUrl ? { url: readyUrl, name: label } : null);
  }, [onReady, readyUrl, label]);
  if (known || !mediaId) return <ImagePlaceholder failure={known ?? { code: 'missing' }} name={name ?? null} />;
  if (!view || view.status === 'loading') {
    return <span className={styles.imagePlaceholder} data-acp-image-loading="" role="img" aria-label={t('sessions.acpImageReading', { name: label })}>
      <PictureGlyph />
      <span className={styles.imagePlaceholderName}>{label}</span>
      <span className={styles.imagePlaceholderReason}>{t('sessions.acpImageLoading')}</span>
    </span>;
  }
  if (view.status === 'failed') return <ImagePlaceholder failure={view.failure} name={name ?? null} />;
  return <>
    <button
      type="button"
      className={styles.imageThumb}
      data-acp-image-thumb=""
      title={label}
      aria-label={t('sessions.acpImageOpen', { name: label })}
      onClick={() => (onOpen ? onOpen({ url: view.url, name: label }) : setOpen(true))}
    >
      <img src={view.url} alt={label} onError={() => failAcpMedia(sessionId, mediaId, { code: 'undecodable' })} />
      <span className={styles.imageThumbZoom} aria-hidden="true">
        <Icon name="maximize" size={11} />
      </span>
    </button>
    {!onOpen && open && createPortal(<AcpImagePreview image={{ url: view.url, name: label }} name={label} onClose={() => setOpen(false)} />, document.body)}
  </>;
}

/** Shared gallery lightbox state for a list of AcpMediaThumb slots. */
function useMediaGallery() {
  const [loaded, setLoaded] = useState<ReadonlyMap<number, CachedImage>>(() => new Map());
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const register = useCallback((index: number, image: CachedImage | null) => {
    setLoaded((current) => {
      const existing = current.get(index);
      if (image == null) {
        if (existing === undefined) return current;
        const next = new Map(current);
        next.delete(index);
        return next;
      }
      if (existing && existing.url === image.url && existing.name === image.name) return current;
      const next = new Map(current);
      next.set(index, image);
      return next;
    });
  }, []);
  const ordered = Array.from(loaded.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([idx, entry]) => ({ idx, entry }));
  const pos = openIndex != null ? ordered.findIndex(({ idx }) => idx === openIndex) : -1;
  const current = pos >= 0 ? ordered[pos].entry : null;
  return {
    loaded,
    openIndex,
    setOpenIndex,
    register,
    ordered,
    pos,
    current,
  };
}

/**
 * The images of the person's own message (R25). A picture this window sent shows
 * from its own copy at once, while it is being sent and afterwards; one that came
 * back with the session — a restore, a replay, another window — shows from the
 * media record the host bound to this very message, so the pictures never land on
 * the wrong one. A picture neither holds says why it is not there: "原图未随历史
 * 提供" when the protocol only referenced it, or the host's own reason.
 */
export function AcpUserImages({ messageId, count, media = [], names = [] }: {
  messageId: string;
  count: number;
  media?: readonly AcpMediaRecord[];
  /** The names the host gave the pictures of this message, so a restored one keeps the
   *  name it arrived with instead of falling back to a generic label (R25). */
  names?: ReadonlyArray<string | null>;
}) {
  const { t } = useTranslation();
  const images = useAcpImages(messageId);
  const mediaGallery = useMediaGallery();
  const [open, setOpen] = useState<number | null>(null);
  // A local copy that will not render falls back to the host's record and its reason.
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set());
  const records = media.filter((record) => record.kind === 'image' && record.messageId === messageId);
  const total = Math.max(count, records.length);
  if (total <= 0) return null;
  const label = (image: CachedImage | undefined) => image?.name || t('sessions.acpImageUnnamed');
  const gallery: Array<{ entry: CachedImage; idx: number }> = [];
  for (let idx = 0; idx < total; idx += 1) {
    const cached = images[idx];
    const local = cached && !broken.has(cached.url) ? cached : undefined;
    const entry = local ?? mediaGallery.loaded.get(idx);
    if (entry) gallery.push({ entry, idx });
  }
  const galleryPos = open != null ? gallery.findIndex(({ idx }) => idx === open) : -1;
  const shown = galleryPos >= 0 ? gallery[galleryPos].entry : undefined;
  return <>
    <ul className={styles.imageGrid} aria-label={t('sessions.acpImages')} data-acp-images="">
      {Array.from({ length: total }, (_, index) => {
        const cached = images[index];
        const image = cached && !broken.has(cached.url) ? cached : undefined;
        const record = records[index];
        return <li key={index} className={styles.imageCell}>
          {image
            ? <button type="button" className={styles.imageThumb} data-acp-image-thumb="" title={label(image)} aria-label={t('sessions.acpImageOpen', { name: label(image) })} onClick={() => setOpen(index)}>
                <img src={image.url} alt={label(image)} onError={() => setBroken((current) => new Set(current).add(image.url))} />
                <span className={styles.imageThumbZoom} aria-hidden="true">
                  <Icon name="maximize" size={11} />
                </span>
              </button>
            : <AcpMediaThumb
                mediaId={record?.id ?? null}
                record={record ?? null}
                name={names[index] ?? cached?.name ?? null}
                onReady={(ready) => mediaGallery.register(index, ready)}
                onOpen={(ready) => { mediaGallery.register(index, ready); setOpen(index); }}
              />}
        </li>;
      })}
    </ul>
    {shown && createPortal(<AcpImagePreview
      image={shown}
      name={label(shown)}
      index={gallery.length > 1 && galleryPos >= 0 ? galleryPos : undefined}
      total={gallery.length > 1 ? gallery.length : undefined}
      onPrev={gallery.length > 1 && galleryPos > 0 ? () => setOpen(gallery[galleryPos - 1].idx) : undefined}
      onNext={gallery.length > 1 && galleryPos >= 0 && galleryPos < gallery.length - 1 ? () => setOpen(gallery[galleryPos + 1].idx) : undefined}
      onClose={() => setOpen(null)}
    />, document.body)}
  </>;
}

/**
 * The pictures the agent sent back with one message (R12/R25): the same real previews,
 * the same stated reasons and the same lifetime as the person's own, bound to the reply
 * the host recorded them with. A picture whose bytes this run no longer holds says why
 * instead of leaving an empty frame. Nothing here ever plays audio: an inbound recording
 * stays named in the reply's text and its bytes stay in the host.
 */
export function AcpInboundImages({ messageId, media = [] }: {
  messageId: string;
  media?: readonly AcpMediaRecord[];
}) {
  const { t } = useTranslation();
  const gallery = useMediaGallery();
  const records = inboundMediaOf(media, messageId).filter((record) => record.kind === 'image');
  if (!records.length) return null;
  const shown = gallery.current;
  return <div className={styles.replyMedia} data-acp-inbound-media="">
    <ul className={styles.imageGrid} aria-label={t('sessions.acpInboundImages')} data-acp-inbound-images="">
      {records.map((record, index) => <li key={record.id} className={styles.imageCell}>
        <AcpMediaThumb
          mediaId={record.id}
          record={record}
          onReady={(ready) => gallery.register(index, ready)}
          onOpen={(ready) => { gallery.register(index, ready); gallery.setOpenIndex(index); }}
        />
      </li>)}
    </ul>
    {shown && createPortal(<AcpImagePreview
      image={shown}
      name={shown.name || t('sessions.acpImageUnnamed')}
      index={gallery.ordered.length > 1 && gallery.pos >= 0 ? gallery.pos : undefined}
      total={gallery.ordered.length > 1 ? gallery.ordered.length : undefined}
      onPrev={gallery.ordered.length > 1 && gallery.pos > 0 ? () => gallery.setOpenIndex(gallery.ordered[gallery.pos - 1].idx) : undefined}
      onNext={gallery.ordered.length > 1 && gallery.pos >= 0 && gallery.pos < gallery.ordered.length - 1 ? () => gallery.setOpenIndex(gallery.ordered[gallery.pos + 1].idx) : undefined}
      onClose={() => gallery.setOpenIndex(null)}
    />, document.body)}
  </div>;
}

/** The pictures one tool call returned (R25): the same real previews and stated
 *  reasons as the person's own, under the step that produced them. */
export function AcpToolImages({ images, media }: {
  images: ReadonlyArray<{ mediaId: string | null }>;
  media: readonly AcpMediaRecord[];
}) {
  const { t } = useTranslation();
  const gallery = useMediaGallery();
  if (!images.length) return null;
  const shown = gallery.current;
  return <>
    <ul className={styles.imageGrid} aria-label={t('sessions.acpToolImages')} data-acp-tool-images="">
      {images.map((image, index) => {
        const record = image.mediaId ? media.find((entry) => entry.id === image.mediaId) ?? null : null;
        return <li key={index} className={styles.imageCell}>
          <AcpMediaThumb
            mediaId={image.mediaId}
            record={record}
            onReady={(ready) => gallery.register(index, ready)}
            onOpen={(ready) => { gallery.register(index, ready); gallery.setOpenIndex(index); }}
          />
        </li>;
      })}
    </ul>
    {shown && createPortal(<AcpImagePreview
      image={shown}
      name={shown.name || t('sessions.acpImageUnnamed')}
      index={gallery.ordered.length > 1 && gallery.pos >= 0 ? gallery.pos : undefined}
      total={gallery.ordered.length > 1 ? gallery.ordered.length : undefined}
      onPrev={gallery.ordered.length > 1 && gallery.pos > 0 ? () => gallery.setOpenIndex(gallery.ordered[gallery.pos - 1].idx) : undefined}
      onNext={gallery.ordered.length > 1 && gallery.pos >= 0 && gallery.pos < gallery.ordered.length - 1 ? () => gallery.setOpenIndex(gallery.ordered[gallery.pos + 1].idx) : undefined}
      onClose={() => gallery.setOpenIndex(null)}
    />, document.body)}
  </>;
}

/** The full picture over the app; click toggles 1:1 zoom, ←/→ steps through multi-image galleries, Escape closes. */
export function AcpImagePreview({
  image,
  name,
  index,
  total,
  onPrev,
  onNext,
  onClose,
}: {
  image: CachedImage;
  name: string;
  index?: number;
  total?: number;
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [zoomed, setZoomed] = useState(false);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    setZoomed(false);
    setDims(null);
  }, [image.url]);

  useEffect(() => {
    if (!onPrev && !onNext) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft' && onPrev) {
        event.preventDefault();
        onPrev();
      } else if (event.key === 'ArrowRight' && onNext) {
        event.preventDefault();
        onNext();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onPrev, onNext]);

  return <GuideDialog open wide title={name} onClose={onClose}>
    <div className={styles.imagePreviewWrap} data-acp-image-preview="" data-zoomed={zoomed || undefined}>
      <div className={styles.imagePreviewBar}>
        {dims && <span className={styles.imagePreviewMeta}>{dims.w} × {dims.h}</span>}
        {total != null && index != null && <span className={styles.imagePreviewMeta} data-acp-image-index="">{index + 1} / {total}</span>}
        <div className={styles.imagePreviewTools}>
          {total != null && total > 1 && <>
            <button type="button" className={styles.imagePreviewBtn} disabled={!onPrev} aria-label={t('sessions.acpImagePrev')} title={t('sessions.acpImagePrev')} onClick={onPrev}>
              <Icon name="chevronLeft" size={13} />
            </button>
            <button type="button" className={styles.imagePreviewBtn} disabled={!onNext} aria-label={t('sessions.acpImageNext')} title={t('sessions.acpImageNext')} onClick={onNext}>
              <Icon name="chevronRight" size={13} />
            </button>
          </>}
          <button
            type="button"
            className={styles.imagePreviewBtn}
            data-acp-image-zoom=""
            aria-pressed={zoomed}
            aria-label={t(zoomed ? 'sessions.acpImageZoomOut' : 'sessions.acpImageZoomIn')}
            title={t(zoomed ? 'sessions.acpImageZoomOut' : 'sessions.acpImageZoomIn')}
            onClick={() => setZoomed((current) => !current)}
          >
            <Icon name={zoomed ? 'minimize' : 'maximize'} size={13} />
            <span>{t(zoomed ? 'sessions.acpImageZoomOut' : 'sessions.acpImageZoomIn')}</span>
          </button>
        </div>
      </div>
      <div className={styles.imagePreview} data-zoomed={zoomed || undefined}>
        <img
          src={image.url}
          alt={name}
          onClick={() => setZoomed((current) => !current)}
          onLoad={(event) => {
            const img = event.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setDims({ w: img.naturalWidth, h: img.naturalHeight });
            }
          }}
        />
      </div>
    </div>
  </GuideDialog>;
}

/** The file name a source path ends in, for either separator. */
function fileNameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/**
 * A picture a tool saved to disk and named only by its path (`[Image: source: …]`):
 * its bytes are not part of the transcript, so the card names the file and opens it
 * with the system viewer instead of drawing an empty frame and repeating the raw line.
 */
export function AcpImageFileCard({ path, onOpenPath }: {
  path: string;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [error, setError] = useState('');
  const name = fileNameOf(path);
  return <div className={styles.imageFileCard} data-acp-image-file="" title={path}>
    <span className={styles.imageFileIcon} aria-hidden="true"><PictureGlyph /></span>
    <span className={styles.imageFileCopy}>
      <span className={styles.imageFileName}>{name}</span>
      <span className={styles.imageFileHint}>{error || t('sessions.acpImageFileHint')}</span>
    </span>
    {onOpenPath && <button type="button" className={styles.linkAction} data-acp-image-file-open="" onClick={() => {
      setError('');
      void onOpenPath(path, { allowOutside: true }).catch((value) => setError(errorMessage(value)));
    }}>{t('sessions.acpImageFileOpen')}</button>}
    <AcpCopyButton text={path} label={t('sessions.acpImageFileCopy')} />
  </div>;
}
