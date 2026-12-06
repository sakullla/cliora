import { memo, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpMediaRecord } from '../../../types/acp';
import { AcpCollapseRail } from './AcpCollapseRail';
import { AcpMessage } from './AcpMessage';
import { carriesInboundImage } from './acpMediaModel';
import { useRevealOnce, useViewMemory } from './acpRenderCache';
import type { AcpMessageItem } from './timelineModel';
import { visibleControls } from './acpView';
import styles from './acp.module.css';

/** The first line worth reading: Markdown heading marks and list bullets dropped. */
function previewOf(items: readonly AcpMessageItem[]): string {
  for (const item of items) {
    for (const line of item.text.split('\n')) {
      const text = line.replace(/^\s*(#{1,6}\s+|[-*+]\s+|>\s*)/, '').trim();
      if (text) return visibleControls(text);
    }
  }
  return '';
}

/**
 * What the agent said before the first prompt (R4): folded into one line with a
 * preview of its first line, opened to read every message whole. Find and locate
 * open it when they target a message inside. The reader's choice is kept in the view
 * memory, so it survives the group leaving the rendered range.
 */
export const AcpStartupGroup = memo(function AcpStartupGroup({
  id,
  items,
  media = [],
  toolName,
  renderMarkdown,
  forceOpen = false,
  locateNonce = 0,
  revealRevision,
  onOpenPath,
  onOpenExternal,
  activeFindItemId = null,
  locatedId = null,
  searchQuery = '',
  searchCase = false,
}: {
  id: string;
  items: readonly AcpMessageItem[];
  /** The conversation's media records, so a picture the agent sent back before the
   *  first prompt still shows with its message (R25). */
  media?: readonly AcpMediaRecord[];
  toolName: string;
  renderMarkdown: boolean;
  forceOpen?: boolean;
  /** Bumped by each deliberate locate of something inside. */
  locateNonce?: number;
  /** Identifies the timeline's current find reveal. With it, a reveal already applied is
   *  remembered for the session, so a remount keeps what the reader folded since. */
  revealRevision?: string;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  onOpenExternal?: (url: string) => Promise<void>;
  activeFindItemId?: string | null;
  locatedId?: string | null;
  searchQuery?: string;
  searchCase?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useViewMemory(id, false);
  const revisioned = revealRevision !== undefined;
  const forceKey = forceOpen ? (revisioned ? `${revealRevision}:locate:${locateNonce}` : 'forced') : '';
  if (useRevealOnce(`group-force:${id}`, forceKey, revisioned)) setOpen(true);
  const preview = previewOf(items);

  return <section className={styles.startup} data-acp-startup={id} data-open={open || undefined} aria-label={t('sessions.acpStartupTitle')}>
    <button ref={toggleRef} type="button" className={styles.startupToggle} aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
      <Icon name="chevronRight" size={12} className={styles.disclosure} />
      <Icon name="info" size={12} />
      <span className={styles.startupTitle}>{t('sessions.acpStartupTitle')}</span>
      {!open && preview && <span className={styles.startupPreview}>{preview}</span>}
    </button>
    {open && <div id={bodyId} className={styles.startupBody}>
      <AcpCollapseRail label={t('sessions.acpStartupTitle')} onCollapse={() => setOpen(false)} headerRef={toggleRef} />
      {items.map((item) => {
        const isFindActive = item.id === activeFindItemId;
        const isLocated = item.id === locatedId;
        return <AcpMessage
          key={item.id}
          message={item}
          toolName={toolName}
          head={false}
          streaming={false}
          renderMarkdown={renderMarkdown}
          onOpenPath={onOpenPath}
          onOpenExternal={onOpenExternal}
          forceOpen={isFindActive || isLocated}
          forceOpenRevision={revisioned ? `${revealRevision}:locate:${isLocated ? locateNonce : 0}` : undefined}
          searchQuery={searchQuery}
          searchCase={searchCase}
          findActive={isFindActive}
          located={isLocated}
          media={carriesInboundImage(media, item.id) ? media : undefined}
        />;
      })}
    </div>}
  </section>;
});
