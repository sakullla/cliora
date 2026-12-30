import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { HistoryMessage } from '../../types/history';
import { historyQuestion } from '../../adapters/historyPrompts';
import { Icon } from '../../components/Icon';
import { MatchedText } from '../../components/MatchedText';
import { DENSITY_METRICS, useInterfaceDensity } from '../../lib/interfaceDensity';
import { searchLabel } from './searchResult';
import { isQuestion } from './messageKind';
import { outlinePromptSummary } from './promptPreview';
import { parseTurnJump } from './virtualBlocks';
import i18n from '../../i18n';
import styles from './SessionSide.module.css';

const LABEL_LENGTH = 140;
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
};

/** The questions of one conversation, in reading order, with cleaned labels for thousands of turns. */
export function outlineOf(messages: readonly HistoryMessage[], toolId: string): OutlineEntry[] {
  const result: OutlineEntry[] = [];
  let index = 0;
  for (const item of messages) {
    if (!isQuestion(item)) continue;
    index += 1;
    // Keep the cleaned question searchable past the short label, without indexing hidden image paths.
    const question = historyQuestion(toolId, item.text) ?? item.text;
    const text = outlinePromptSummary(question, Number.POSITIVE_INFINITY, (count, firstLabel) =>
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
    });
  }
  return result;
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
  onPick,
  activeId,
  compact = false,
}: {
  entries: readonly OutlineEntry[];
  onPick: (id: string) => void;
  /** Live active prompt id tracked by SessionReader (avoids O(N) DOM scans on huge transcripts). */
  activeId: string | null;
  /** Compact mode inside the narrow More menu (omits duplicate navigation controls). */
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const { density } = useInterfaceDensity();
  const rowHeight = DENSITY_METRICS[density].rowCompact;
  const [filterQuery, setFilterQuery] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(480);
  const list = useRef<HTMLOListElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);

  const current = activeId ?? entries[0]?.id ?? null;
  const focusAfterScroll = useRef<number | null>(null);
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
  const selected = useMemo(() => trimmedQuery ? filtered.findIndex(entry => entry.id === current) : activeEntryIndex,
    [trimmedQuery, filtered, current, activeEntryIndex]);
  const last = filtered.length - 1;

  function revealRow(box: HTMLOListElement, index: number) {
    const top = index * rowHeight;
    if (top < box.scrollTop) box.scrollTop = top;
    else if (top + rowHeight > box.scrollTop + box.clientHeight) box.scrollTop = Math.max(0, top + rowHeight - box.clientHeight);
    if (virtualized) setScrollTop(box.scrollTop);
  }
  function focusRow(index: number) {
    const box = list.current;
    const entry = filtered[index];
    if (!box || !entry) return;
    revealRow(box, index);
    const row = box.querySelector<HTMLButtonElement>(`[data-outline-index="${entry.index}"]`);
    if (row) row.focus({ preventScroll: true });
    else focusAfterScroll.current = entry.index;
  }
  useLayoutEffect(() => {
    const pending = focusAfterScroll.current;
    if (pending === null) return;
    focusAfterScroll.current = null;
    list.current?.querySelector<HTMLButtonElement>(`[data-outline-index="${pending}"]`)?.focus({ preventScroll: true });
  }, [scrollTop, filtered]);

  function changeFilter(value: string) {
    setFilterQuery(value);
    focusAfterScroll.current = null;
    setScrollTop(0);
    if (list.current) list.current.scrollTop = 0;
  }

  // Follow the active question without scrolling the reader or its containing menu.
  useLayoutEffect(() => {
    const box = list.current;
    if (!box || selected < 0 || !current || box.contains(document.activeElement)) return;
    if (!trimmedQuery || document.activeElement !== filterInput.current) revealRow(box, selected);
  }, [current, selected, virtualized, trimmedQuery, rowHeight, viewportH]);

  if (!entries.length) return <p className={styles.outlineEmpty}>{t('records.outline.empty')}</p>;

  const total = entries.length;
  const digits = String(total).length;
  const idxWidth = `${Math.max(2, digits) + 0.6}ch`;
  const progressPct = total > 0 ? Math.min(100, Math.max(0, ((activeEntryIndex + 1) / total) * 100)) : 0;
  const showSearch = total >= OUTLINE_SEARCH_THRESHOLD || trimmedQuery.length > 0;

  function stepTo(index: number) {
    if (filtered[index]) onPick(filtered[index].id);
  }

  let visibleEntries: readonly OutlineEntry[] = filtered;
  let firstIndex = 0;
  let topPad = 0;
  let bottomPad = 0;
  if (virtualized) {
    const start = Math.max(0, Math.floor(scrollTop / rowHeight) - OUTLINE_OVERSCAN);
    const visibleCount = Math.ceil(Math.max(200, viewportH) / rowHeight) + OUTLINE_OVERSCAN * 2;
    const end = Math.min(filtered.length - 1, start + visibleCount);
    firstIndex = start;
    visibleEntries = filtered.slice(start, end + 1);
    topPad = start * rowHeight;
    bottomPad = Math.max(0, (filtered.length - 1 - end) * rowHeight);
  }

  const tabStop = selected >= firstIndex && selected < firstIndex + visibleEntries.length
    ? selected : Math.max(firstIndex, Math.min(last, Math.ceil(scrollTop / rowHeight)));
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
            onChange={event => changeFilter(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                if (event.repeat) return;
                stepTo(0);
                if (turnJump !== null) changeFilter('');
              } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                focusRow(event.key === 'ArrowDown' ? 0 : last);
              } else if (event.key === 'Escape' && filterQuery) {
                event.preventDefault();
                event.stopPropagation();
                changeFilter('');
              }
            }}
          />
          {filterQuery && (
            <button
              type="button"
              className={styles.outlineClear}
              aria-label={t('records.outline.clearFilter')}
              title={t('records.outline.clearFilter')}
              onClick={() => { changeFilter(''); filterInput.current?.focus(); }}
            >
              <Icon name="close" size={12} />
            </button>
          )}
        </div>
      )}
      {!compact && total > 1 && (
        <div className={styles.outlineNav} role="toolbar" aria-label={t('records.outline.navAria')}>
          <span className={styles.outlinePos} role="status" title={t('records.outline.positionTitle', { current: (activeEntryIndex + 1).toLocaleString(), total: total.toLocaleString() })}>
            {trimmedQuery
              ? t('records.outline.filterCount', { count: filtered.length.toLocaleString(), total: total.toLocaleString() })
              : `${(activeEntryIndex + 1).toLocaleString()} / ${total.toLocaleString()}`}
          </span>
          <div className={styles.outlineButtons}>
            <button type="button" disabled={last < 0 || selected === 0} aria-label={t('records.reader.firstTitle')} title={t('records.reader.firstTitle')} onClick={() => stepTo(0)}>
              <Icon name="chevronUp" size={13} />
            </button>
            <button type="button" disabled={last < 0 || selected === 0} aria-label={t('records.reader.prevQuestionTitle')} title={t('records.reader.prevQuestionTitle')} onClick={() => stepTo(selected < 0 ? last : selected - 1)}>
              <Icon name="arrowUp" size={13} />
            </button>
            <button type="button" disabled={selected >= last} aria-label={t('records.reader.nextQuestionTitle')} title={t('records.reader.nextQuestionTitle')} onClick={() => stepTo(selected + 1)}>
              <Icon name="arrowDown" size={13} />
            </button>
            <button type="button" disabled={selected >= last} aria-label={t('records.reader.latestTitle')} title={t('records.reader.latestTitle')} onClick={() => stepTo(last)}>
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
          {visibleEntries.map((entry, offset) => {
            const index = firstIndex + offset;
            const label = searchLabel(entry.text, trimmedQuery).slice(0, LABEL_LENGTH) || t('records.outline.untitled');
            const stamp = shortTimestamp(entry.timestamp);
            const title = [`#${entry.index}`, stamp, label].filter(Boolean).join(' · ');
            const isJumpHit = turnJump !== null && entry.index === turnJump;
            return (
              <li key={entry.id} data-virtual-row={virtualized || undefined}>
                <button
                  type="button"
                  tabIndex={index === tabStop ? 0 : -1}
                  aria-label={`#${entry.index} · ${label}`}
                  data-outline-id={entry.id}
                  data-outline-index={entry.index}
                  data-jump-hit={isJumpHit || undefined}
                  aria-current={entry.id === current ? 'location' : undefined}
                  title={title}
                  onClick={() => onPick(entry.id)}
                  onKeyDown={event => {
                    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
                    const page = Math.max(1, Math.floor((list.current?.clientHeight ?? viewportH) / rowHeight) - 1);
                    const next = event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1
                      : event.key === 'Home' ? 0 : event.key === 'End' ? last
                        : event.key === 'PageDown' ? index + page : event.key === 'PageUp' ? index - page : null;
                    if (next !== null) {
                      event.preventDefault();
                      focusRow(Math.min(last, Math.max(0, next)));
                    } else if (event.key === 'Escape' && filterInput.current) {
                      event.preventDefault();
                      event.stopPropagation();
                      filterInput.current.focus();
                    }
                  }}
                >
                  <span aria-hidden="true">{entry.index}</span>
                  <span><MatchedText text={label} query={trimmedQuery} literal /></span>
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
