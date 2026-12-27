import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { HistoryMessage } from '../../types/history';
import { Icon } from '../../components/Icon';
import { isQuestion } from './messageKind';
import { outlinePromptSummary } from './promptPreview';
import { parseTurnJump } from './virtualBlocks';
import i18n from '../../i18n';
import styles from './SessionSide.module.css';

const LABEL_LENGTH = 140;
/** Row height (px) for virtualized outline calculations (matches compact row metrics). */
const OUTLINE_ROW_H = 34;
const OUTLINE_VIRTUAL_THRESHOLD = 80;
const OUTLINE_OVERSCAN = 14;
const OUTLINE_SEARCH_THRESHOLD = 6;

export type OutlineEntry = {
  id: string;
  /** 1-based prompt index across the full conversation. */
  index: number;
  text: string;
  /** Lowercased search haystack for fast filtering across thousands of entries. */
  searchText: string;
  timestamp: number | null;
  hasImage: boolean;
};

/** The questions of one conversation, in reading order, with cleaned labels for thousands of turns. */
export function outlineOf(messages: readonly HistoryMessage[]): OutlineEntry[] {
  const result: OutlineEntry[] = [];
  let index = 0;
  for (const item of messages) {
    if (!isQuestion(item)) continue;
    index += 1;
    const hasImage = /<image\b/i.test(item.text);
    const text = outlinePromptSummary(item.text, LABEL_LENGTH, (count, firstLabel) =>
      count > 1
        ? i18n.t('records.outline.imagesBadge', { count })
        : i18n.t('records.outline.imageBadge', { label: firstLabel }),
    );
    result.push({
      id: item.id,
      index,
      text,
      searchText: text.toLowerCase(),
      timestamp: item.timestamp,
      hasImage,
    });
  }
  return result;
}

/** Fallback DOM reader when no external virtualized activeId is supplied (small sessions). */
function readingQuestion(scroller: HTMLElement): string | null {
  const questions = scroller.querySelectorAll<HTMLElement>('[data-message-id][data-role="user"]:not([data-context])');
  if (!questions.length) return null;
  const edge = scroller.getBoundingClientRect().top + (Number.parseFloat(getComputedStyle(questions[0]).scrollMarginTop) || 0) + 8;
  let current = questions[0];
  for (const question of questions) {
    if (question.getBoundingClientRect().top > edge) break;
    current = question;
  }
  return current.dataset.messageId ?? null;
}

function shortTimestamp(ms: number | null): string {
  if (ms === null) return '';
  const locale = i18n.language === 'en' ? 'en-US' : 'zh-CN';
  const d = new Date(ms);
  return d.toLocaleString(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/**
 * Virtualized, searchable question outline designed for conversations ranging from a handful
 * to thousands of prompts. Supports keyword filtering, `#N` direct turn jumps, prev/next/top/bottom
 * stepping, and O(1) active-row tracking without DOM thrashing.
 */
export function SessionOutline({
  entries,
  scroller,
  onPick,
  activeId,
  compact = false,
}: {
  entries: readonly OutlineEntry[];
  scroller: RefObject<HTMLElement | null>;
  onPick: (id: string) => void;
  /** Live active prompt id tracked by SessionReader (avoids O(N) DOM scans on huge transcripts). */
  activeId?: string | null;
  /** Compact mode inside the narrow More menu (omits duplicate navigation controls). */
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const [fallbackCurrent, setFallbackCurrent] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(480);
  // A question near the end cannot reach the top edge; hold the picked highlight until scroll moves.
  const picked = useRef<{ id: string; scrollTop: number } | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);

  const controlled = activeId !== undefined;
  const current = controlled ? (activeId ?? entries[0]?.id ?? null) : (fallbackCurrent ?? entries[0]?.id ?? null);

  // Reset filter when switching to another conversation.
  const identity = entries.length ? `${entries[0].id}:${entries[entries.length - 1].id}:${entries.length}` : '';
  useEffect(() => {
    setFilterQuery('');
    setScrollTop(0);
    if (list.current) list.current.scrollTop = 0;
  }, [identity]);

  // Fallback scroll listener only when not driven by SessionReader's virtual tracker.
  useEffect(() => {
    if (controlled) return;
    const container = scroller.current;
    if (!container) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (picked.current && Math.abs(picked.current.scrollTop - container.scrollTop) <= 2) {
        setFallbackCurrent(picked.current.id);
        return;
      }
      picked.current = null;
      setFallbackCurrent(readingQuestion(container));
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    schedule();
    container.addEventListener('scroll', schedule, { passive: true });
    return () => { cancelAnimationFrame(frame); container.removeEventListener('scroll', schedule); };
  }, [controlled, scroller, identity]);

  const entryIndexById = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < entries.length; i++) map.set(entries[i].id, i);
    return map;
  }, [entries]);

  const trimmedQuery = filterQuery.trim();
  const turnJump = useMemo(() => parseTurnJump(trimmedQuery, entries.length), [trimmedQuery, entries.length]);

  const filtered = useMemo(() => {
    if (!trimmedQuery) return entries;
    const q = trimmedQuery.toLowerCase();
    const matched: OutlineEntry[] = [];
    const jumpEntry = turnJump !== null ? entries[turnJump - 1] : null;
    if (jumpEntry) matched.push(jumpEntry);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (jumpEntry && entry.id === jumpEntry.id) continue;
      if (entry.searchText.includes(q) || String(entry.index) === trimmedQuery) {
        matched.push(entry);
      }
    }
    return matched;
  }, [entries, trimmedQuery, turnJump]);

  const virtualized = filtered.length > OUTLINE_VIRTUAL_THRESHOLD;

  // Track outline list viewport size for virtualization.
  useEffect(() => {
    const box = list.current;
    if (!box || !virtualized) return;
    const measure = () => { if (box.clientHeight) setViewportH(box.clientHeight); };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [virtualized]);

  const activeEntryIndex = current ? (entryIndexById.get(current) ?? 0) : 0;

  // Keep the active prompt smoothly scrolled into view inside the outline's own scroll box.
  useEffect(() => {
    const box = list.current;
    if (!box || !current || trimmedQuery) return;
    if (virtualized) {
      const top = activeEntryIndex * OUTLINE_ROW_H;
      const bottom = top + OUTLINE_ROW_H;
      if (top < box.scrollTop) box.scrollTop = top;
      else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = Math.max(0, bottom - box.clientHeight);
      return;
    }
    const item = box.querySelector<HTMLElement>('[aria-current]');
    if (!item) return;
    const outer = box.getBoundingClientRect();
    const inner = item.getBoundingClientRect();
    if (inner.top < outer.top) box.scrollTop += inner.top - outer.top;
    else if (inner.bottom > outer.bottom) box.scrollTop += inner.bottom - outer.bottom;
  }, [current, activeEntryIndex, virtualized, trimmedQuery]);

  if (!entries.length) return <p className={styles.outlineEmpty}>{t('records.outline.empty')}</p>;

  const total = entries.length;
  const digits = String(total).length;
  const idxWidth = `${Math.max(2, digits) + 0.6}ch`;
  const progressPct = total > 0 ? Math.min(100, Math.max(0, ((activeEntryIndex + 1) / total) * 100)) : 0;
  const showSearch = total >= OUTLINE_SEARCH_THRESHOLD || trimmedQuery.length > 0;

  const pickEntry = (entry: OutlineEntry) => {
    onPick(entry.id);
    if (!controlled) {
      picked.current = { id: entry.id, scrollTop: scroller.current?.scrollTop ?? 0 };
      setFallbackCurrent(entry.id);
    }
  };

  const stepTo = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(total - 1, nextIndex));
    const entry = entries[clamped];
    if (entry) pickEntry(entry);
  };

  let visibleEntries: readonly OutlineEntry[] = filtered;
  let topPad = 0;
  let bottomPad = 0;
  if (virtualized) {
    const start = Math.max(0, Math.floor(scrollTop / OUTLINE_ROW_H) - OUTLINE_OVERSCAN);
    const visibleCount = Math.ceil(Math.max(200, viewportH) / OUTLINE_ROW_H) + OUTLINE_OVERSCAN * 2;
    const end = Math.min(filtered.length - 1, start + visibleCount);
    visibleEntries = filtered.slice(start, end + 1);
    topPad = start * OUTLINE_ROW_H;
    bottomPad = Math.max(0, (filtered.length - 1 - end) * OUTLINE_ROW_H);
  }

  return (
    <div className={styles.outlineWrap} data-compact={compact || undefined} style={{ '--outline-idx-w': idxWidth } as CSSProperties}>
      {!compact && total > 1 && (
        <div className={styles.outlineProgress} aria-hidden="true">
          <span style={{ width: `${progressPct}%` }} />
        </div>
      )}
      {showSearch && (
        <div className={styles.outlineSearch}>
          <Icon name="search" size={13} />
          <input
            ref={filterInput}
            type="text"
            aria-label={t('records.outline.filterAria')}
            placeholder={t('records.outline.filterPlaceholder')}
            value={filterQuery}
            onChange={(event) => {
              setFilterQuery(event.target.value);
              setScrollTop(0);
              if (list.current) list.current.scrollTop = 0;
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                if (turnJump !== null) {
                  stepTo(turnJump - 1);
                  setFilterQuery('');
                } else if (filtered.length > 0) {
                  pickEntry(filtered[0]);
                }
              } else if (event.key === 'Escape' && filterQuery) {
                event.stopPropagation();
                setFilterQuery('');
              }
            }}
          />
          {filterQuery && (
            <button
              type="button"
              className={styles.outlineClear}
              aria-label={t('records.outline.clearFilter')}
              title={t('records.outline.clearFilter')}
              onClick={() => { setFilterQuery(''); filterInput.current?.focus(); }}
            >
              <Icon name="close" size={12} />
            </button>
          )}
        </div>
      )}
      {!compact && total > 1 && (
        <div className={styles.outlineNav} role="toolbar" aria-label={t('records.outline.navAria')}>
          <span className={styles.outlinePos} title={t('records.outline.positionTitle', { current: (activeEntryIndex + 1).toLocaleString(), total: total.toLocaleString() })}>
            {trimmedQuery
              ? t('records.outline.filterCount', { count: filtered.length.toLocaleString(), total: total.toLocaleString() })
              : `${(activeEntryIndex + 1).toLocaleString()} / ${total.toLocaleString()}`}
          </span>
          <div className={styles.outlineButtons}>
            <button type="button" disabled={activeEntryIndex <= 0} aria-label={t('records.reader.firstTitle')} title={t('records.reader.firstTitle')} onClick={() => stepTo(0)}>
              <Icon name="chevronUp" size={13} />
            </button>
            <button type="button" disabled={activeEntryIndex <= 0} aria-label={t('records.reader.prevQuestionTitle')} title={t('records.reader.prevQuestionTitle')} onClick={() => stepTo(activeEntryIndex - 1)}>
              <Icon name="arrowUp" size={13} />
            </button>
            <button type="button" disabled={activeEntryIndex >= total - 1} aria-label={t('records.reader.nextQuestionTitle')} title={t('records.reader.nextQuestionTitle')} onClick={() => stepTo(activeEntryIndex + 1)}>
              <Icon name="arrowDown" size={13} />
            </button>
            <button type="button" disabled={activeEntryIndex >= total - 1} aria-label={t('records.reader.latestTitle')} title={t('records.reader.latestTitle')} onClick={() => stepTo(total - 1)}>
              <Icon name="chevronDown" size={13} />
            </button>
          </div>
        </div>
      )}
      {filtered.length === 0 ? (
        <p className={styles.outlineEmpty}>{t('records.outline.noMatch')}</p>
      ) : (
        <ol
          className={styles.outline}
          ref={list}
          data-virtual={virtualized || undefined}
          onScroll={virtualized ? (event) => setScrollTop(event.currentTarget.scrollTop) : undefined}
        >
          {topPad > 0 && <li className={styles.outlineSpacer} aria-hidden="true" style={{ height: topPad }} />}
          {visibleEntries.map((entry) => {
            const label = entry.text || t('records.outline.untitled');
            const stamp = shortTimestamp(entry.timestamp);
            const title = [`#${entry.index}`, stamp, label].filter(Boolean).join(' · ');
            const isJumpHit = turnJump !== null && entry.index === turnJump;
            return (
              <li key={entry.id} data-virtual-row={virtualized || undefined}>
                <button
                  type="button"
                  data-outline-id={entry.id}
                  data-outline-index={entry.index}
                  data-jump-hit={isJumpHit || undefined}
                  aria-current={entry.id === current ? 'location' : undefined}
                  title={title}
                  onClick={() => pickEntry(entry)}
                >
                  <span aria-hidden="true">{entry.index}</span>
                  <span>{label}</span>
                </button>
              </li>
            );
          })}
          {bottomPad > 0 && <li className={styles.outlineSpacer} aria-hidden="true" style={{ height: bottomPad }} />}
        </ol>
      )}
    </div>
  );
}
