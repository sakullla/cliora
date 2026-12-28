import { Fragment, useEffect, useRef, type MouseEvent } from 'react';
import { visibleMessageText } from '@cliora/features/sessions/acp/acpView';
import type { AcpMediaRecord, AcpMessage } from '@cliora/types/acp';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { MarkdownProse } from '../MarkdownProse';
import { LazyMediaImage, type MediaPreviewPayload } from './LazyMediaImage';
import styles from './Message.module.css';

type MessageProps = {
  message: AcpMessage;
  images: readonly AcpMediaRecord[];
  hostId: string | null;
  sessionId: string;
  searchQuery: string;
  /** Its actions are shown. One message at a time. */
  active: boolean;
  onToggle: (id: string) => void;
  onCopy: (text: string) => void;
  onQuote?: (text: string) => void;
  onPreview?: (media: MediaPreviewPayload) => void;
  onToast?: (message: string) => void;
};

/** Copy and quote appear after a tap on the message, or with the button that the keyboard and screen readers reach. */
export function Message({
  message,
  images,
  hostId,
  sessionId,
  searchQuery,
  active,
  onToggle,
  onCopy,
  onQuote,
  onPreview,
  onToast,
}: MessageProps) {
  const { t } = useMobileI18n();
  const actionsRef = useRef<HTMLDivElement | null>(null);
  const text = visibleMessageText(message).trim();
  const files = (message.attachments ?? []).filter((item) => item.type === 'file');
  const own = message.role === 'user';

  useEffect(() => {
    if (active) actionsRef.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const onTap = (event: MouseEvent) => {
    if (!text || (event.target as Element).closest('a, button')) return;
    if (window.getSelection()?.toString()) return;
    onToggle(message.id);
  };

  return (
    <div
      className={own ? styles.own : styles.agent}
      onClick={onTap}
      data-testid={`msg-${own ? 'user' : 'agent'}-${message.id}`}
    >
      <div className={own ? styles.bubble : undefined}>
        {images.length > 0 && (
          <div className={styles.images}>
            {images.map((image) => (
              <LazyMediaImage
                key={image.id}
                hostId={hostId}
                sessionId={sessionId}
                mediaId={image.id}
                mimeType={image.mimeType}
                available={image.available}
                reason={image.reason}
                onPreview={onPreview}
              />
            ))}
          </div>
        )}
        {files.map((file, index) => <div key={index} className={styles.file}>{file.name}</div>)}
        {text && (own
          ? <div className={styles.text}>{highlighted(text, searchQuery)}</div>
          : <MarkdownProse text={text} onToast={onToast} />)}
      </div>
      {text && (
        <button
          type="button"
          className={styles.reveal}
          aria-expanded={active}
          onClick={() => onToggle(message.id)}
          data-testid={`msg-toggle-${message.id}`}
        >
          {t('acp.msg.actions')}
        </button>
      )}
      {active && (
        <div ref={actionsRef} className={styles.actions} data-testid={`msg-actions-${message.id}`}>
          <button type="button" className={styles.action} onClick={() => onCopy(text)} data-testid={`msg-copy-${message.id}`}>
            {t('chat.copyMessage')}
          </button>
          {onQuote && (
            <button type="button" className={styles.action} onClick={() => onQuote(text)} data-testid={`msg-quote-${message.id}`}>
              {t('chat.quoteToDraft')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function highlighted(text: string, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const parts: React.ReactNode[] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, from)) {
    parts.push(<Fragment key={`t${at}`}>{text.slice(from, at)}</Fragment>);
    from = at + needle.length;
    parts.push(<mark key={at} className={styles.mark}>{text.slice(at, from)}</mark>);
  }
  return [...parts, <Fragment key="end">{text.slice(from)}</Fragment>];
}
