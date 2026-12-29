import type { TurnOutlineItem } from '@cliora/features/sessions/acp/turnOutlineModel';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { BottomSheet } from '../BottomSheet';
import styles from './TurnOutlineSheet.module.css';

const STATUS_KEYS = {
  running: 'chat.outlineStatus.running',
  waiting: 'chat.outlineStatus.waiting',
  failed: 'chat.outlineStatus.failed',
  cancelled: 'chat.outlineStatus.cancelled',
} as const;

/**
 * Conversation turn outline sheet: lists every main user turn with status and changed-file stats.
 * Tapping a turn jumps directly to its prompt in the timeline.
 */
export function TurnOutlineSheet({
  open,
  turns,
  canLoadMore,
  loadingMore,
  onLoadMore,
  onSelect,
  onClose,
}: {
  open: boolean;
  turns: readonly TurnOutlineItem[];
  canLoadMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onSelect: (turn: TurnOutlineItem) => void;
  onClose: () => void;
}) {
  const { t } = useMobileI18n();
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={t('chat.outline')}
      subtitle={t('chat.outlineCount', { count: turns.length })}
      tall
      testId="turn-outline-sheet"
    >
      {canLoadMore && (
        <button
          type="button"
          className={styles.earlier}
          disabled={loadingMore}
          onClick={onLoadMore}
          data-testid="outline-load-more-btn"
        >
          {loadingMore ? t('common.loading') : t('chat.loadEarlier')}
        </button>
      )}
      <div className={styles.list}>
        {turns.map((turn) => {
          const prompt = turn.prompt
            || (turn.attachmentCount > 0
              ? t('chat.outlineAttachmentOnly', { count: turn.attachmentCount })
              : t('chat.outlineTurn', { index: turn.index }));
          const statusKey = turn.status === 'done' ? null : STATUS_KEYS[turn.status];
          const showDot = turn.status === 'running' || turn.status === 'waiting' || turn.status === 'failed';
          return (
            <button
              key={`${turn.index}:${turn.itemId}`}
              type="button"
              className={styles.row}
              onClick={() => onSelect(turn)}
              data-testid={`outline-turn-${turn.index}`}
            >
              <span className={styles.ordinal}>{`#${turn.index}`}</span>
              <span className={styles.body}>
                <span className={styles.prompt}>{prompt}</span>
                {(statusKey || turn.changedFilesCount > 0) && (
                  <span className={styles.meta}>
                    {showDot && <span className={styles.dot} data-status={turn.status} aria-hidden="true" />}
                    {statusKey && (
                      <span className={styles.status} data-status={turn.status}>
                        {t(statusKey)}
                      </span>
                    )}
                    {turn.changedFilesCount > 0 && (
                      <span>{t('chat.fileCount', { count: turn.changedFilesCount })}</span>
                    )}
                    {turn.addedLines > 0 && <span className={styles.added}>{`+${turn.addedLines}`}</span>}
                    {turn.removedLines > 0 && <span className={styles.removed}>{`−${turn.removedLines}`}</span>}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </BottomSheet>
  );
}
