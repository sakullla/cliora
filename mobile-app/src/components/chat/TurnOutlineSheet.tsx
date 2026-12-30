import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MatchedText } from '@cliora/components/MatchedText';
import { visibleMessageText } from '@cliora/features/sessions/acp/acpView';
import type { AcpTimelineItem } from '@cliora/types/acp';
import { SearchField, Select } from '../ui';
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
  timeline,
  currentId,
  canLoadMore,
  loadingMore,
  onLoadMore,
  onSelect,
  onClose,
}: {
  open: boolean;
  turns: readonly TurnOutlineItem[];
  timeline: readonly AcpTimelineItem[];
  currentId: string | null;
  canLoadMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onSelect: (turn: TurnOutlineItem) => void;
  onClose: () => void;
}) {
  const { t } = useMobileI18n();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'changed' | 'failed'>('all');
  const list = useRef<HTMLDivElement>(null);
  const term = query.trim().toLowerCase();
  const prompts = useMemo(() => {
    const bodies = new Map<string, string>();
    if (open && term) {
      for (const item of timeline) {
        if (item.kind === 'message' && item.role === 'user' && !item.subagent) {
          bodies.set(item.id, visibleMessageText(item).replace(/\s+/g, ' '));
        }
      }
    }
    return bodies;
  }, [timeline, open, !!term]);
  const visible = turns.filter(turn => {
    if (filter === 'changed' && !turn.changedFilesCount) return false;
    if (filter === 'failed' && turn.status !== 'failed') return false;
    if (!term) return true;
    if (/^#\d+$/.test(term)) return turn.index === Number(term.slice(1));
    return (prompts.get(turn.itemId) || turn.prompt).toLowerCase().includes(term);
  });
  const current = visible.find(turn => turn.itemId === currentId);
  useLayoutEffect(() => {
    if (!open) {
      setQuery('');
      setFilter('all');
      return;
    }
    const body = list.current?.parentElement;
    if (!body) return;
    const selected = list.current?.querySelector<HTMLElement>('[aria-current]');
    if (!term && filter === 'all' && selected) {
      const top = selected.getBoundingClientRect().top - body.getBoundingClientRect().top;
      body.scrollTop += top - body.clientHeight / 2 + selected.offsetHeight / 2;
    } else body.scrollTop = 0;
  }, [open, term, filter, current?.index]);
  const choices = [
    { value: 'all', label: t('chat.allTurns') },
    { value: 'changed', label: t('chat.turnsChanged') },
    { value: 'failed', label: t('chat.outlineStatus.failed') },
  ] as const;
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={t('chat.outline')}
      subtitle={t('chat.outlineCount', { count: visible.length })}
      tall
      testId="turn-outline-sheet"
    >
      <div className={styles.tools}>
        <SearchField label={t('chat.findTurn')} value={query} onChange={setQuery} testId="outline-search"
          onKeyDown={event => {
            if (event.key === 'Enter' && visible.length === 1) {
              event.preventDefault();
              onSelect(visible[0]);
            }
          }} />
        <Select value={filter} options={[...choices]} label={t('chat.outline')} onChange={setFilter} testId="outline-filter" />
      </div>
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
      <div className={styles.list} ref={list}>
        {!visible.length && <p className={styles.empty} role="status">{t('chat.searchNoMatches')}</p>}
        {visible.map((turn) => {
          const body = prompts.get(turn.itemId);
          const at = body?.toLowerCase().indexOf(term) ?? -1;
          const start = Math.max(0, at - 12);
          const excerpt = body && at >= 0 ? (start > 0 ? '…' : '') + body.slice(start, at + term.length + 80) : '';
          const prompt = excerpt || turn.prompt
            || (turn.attachmentCount > 0
              ? t('chat.outlineAttachmentOnly', { count: turn.attachmentCount })
              : t('chat.outlineTurn', { index: turn.index }));
          const statusKey = turn.status === 'done' ? null : STATUS_KEYS[turn.status];
          const showDot = turn.status === 'running' || turn.status === 'waiting' || turn.status === 'failed';
          return (
            <button
              key={turn.itemId}
              type="button"
              className={styles.row}
              aria-current={turn.itemId === currentId ? 'location' : undefined}
              onClick={() => onSelect(turn)}
              data-testid={`outline-turn-${turn.index}`}
            >
              <span className={styles.ordinal}>{`#${turn.index}`}</span>
              <span className={styles.body}>
                <span className={styles.prompt}><MatchedText text={prompt} query={term} literal /></span>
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
