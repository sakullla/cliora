import { useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, IconButton } from '../../components/ui';
import { displayPath, distinctPaths } from '../../lib/paths';
import type { CrossSessionAcpMatch, OpenAcpSearchResult } from './acp/acpSearch';
import type { PaneGridPlacement } from './grid/workbenchGridModel';
import styles from './SessionFind.module.css';

type FindMode = 'current' | 'all';

type SessionFindProps = {
  inputRef: RefObject<HTMLInputElement | null>;
  placement?: PaneGridPlacement;
  inspectorWidth: number;
  conversation: boolean;
  canCrossSearch: boolean;
  mode: FindMode;
  query: string;
  matchCase: boolean;
  index: number;
  total: number;
  results: OpenAcpSearchResult | null;
  onMode: (value: FindMode) => void;
  onQuery: (value: string) => void;
  onMatchCase: (value: boolean) => void;
  onStep: (delta: -1 | 0 | 1) => void;
  onJump: (match: CrossSessionAcpMatch) => void;
  onOpenRecords?: () => void;
  onClose: () => void;
};

// An absolutely positioned grid child needs an explicit end line. An automatic
// end otherwise stretches the overlay from the current pane to the canvas edge.
function gridTrack(track: number | string | undefined) {
  return typeof track === 'number' ? `${track} / span 1` : track;
}

export function SessionFind({
  inputRef, placement, inspectorWidth, conversation, canCrossSearch, mode, query, matchCase,
  index, total, results, onMode, onQuery, onMatchCase, onStep, onJump, onOpenRecords, onClose,
}: SessionFindProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  const all = canCrossSearch && mode === 'all';
  const searching = query.trim() !== '';
  const label = t(conversation || all ? 'sessions.acpFindPlaceholder' : 'sessions.findPlaceholder');
  const groups = results?.groups ?? [];
  const paths = distinctPaths(groups.map(group => group.directory), 1);

  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query, matchCase]);

  function changeMode(next: FindMode) {
    onMode(next);
    inputRef.current?.focus();
  }

  function jump(hit: CrossSessionAcpMatch) {
    // Keep the list for quick successive jumps when there is still room to read
    // below it. In a small split, return to the query and its next/prev controls.
    const panel = listRef.current?.parentElement;
    const log = panel?.closest('[data-grid-topology]')?.querySelector('[data-pane-session][data-focused] [data-acp-timeline-frame]');
    if (panel && (!log || log.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom < 96)) {
      changeMode('current');
    }
    onJump(hit);
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    const input = event.target === inputRef.current;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (input && event.key === 'Enter') {
      event.preventDefault();
      if (!all) onStep(event.shiftKey ? -1 : 1);
      else if (groups[0]?.matches[0]) jump(groups[0].matches[0]);
    } else if (all && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-cross-hit]') ?? []);
      const current = buttons.indexOf(event.target as HTMLButtonElement);
      if (!buttons.length || (!input && current < 0)) return;
      event.preventDefault();
      const next = event.key === 'ArrowDown' ? current + 1 : input ? buttons.length - 1 : current - 1;
      (buttons[next] ?? inputRef.current)?.focus();
    }
  }

  return <div
    className={styles.layer}
    data-split={placement ? '' : undefined}
    style={{
      gridColumn: gridTrack(placement?.gridColumn),
      gridRow: gridTrack(placement?.gridRow),
      '--find-inset': `${inspectorWidth}px`,
    } as CSSProperties}
  >
    <div className={styles.panel} role="search" data-find-mode={all ? 'all' : 'current'}
      data-conversation={conversation || undefined} onKeyDown={handleKey}>
      <div className={styles.bar}>
        <div className={styles.field} data-field-frame="">
          <input
            ref={inputRef}
            type="search"
            value={query}
            placeholder={label}
            aria-label={label}
            spellCheck={false}
            onChange={event => onQuery(event.target.value)}
          />
        </div>
        <Button
          variant="ghost" size="sm" className={styles.matchCase}
          aria-pressed={matchCase} aria-label={t('sessions.findCase')} title={t('sessions.findCase')}
          onClick={() => { onMatchCase(!matchCase); inputRef.current?.focus(); }}
        >Aa</Button>
        {canCrossSearch && <div className={styles.scope} role="group" aria-label={t('sessions.acpFindConversation')}>
          <button
            type="button" data-find-mode-btn="current" aria-pressed={!all}
            aria-label={t('sessions.findModeCurrent')} title={t('sessions.findModeCurrent')}
            onClick={() => {
              changeMode('current');
              // Refit this hit under the smaller bar only on a deliberate scope change.
              if (all && conversation) onStep(0);
            }}
          >{t('sessions.findScopeCurrent')}</button>
          <button
            type="button" data-find-mode-btn="all" aria-pressed={all}
            aria-label={t('sessions.findModeAllOpen')} title={t('sessions.findModeAllOpen')}
            onClick={() => changeMode('all')}
          >{t('sessions.findScopeAll')}</button>
        </div>}
        {!all && <div className={styles.navigation}>
          {searching && <span className={styles.count} role="status" data-empty={!total || undefined}>
            {total > 0 ? t('sessions.findMatchCount', { current: index + 1, total }) : t('sessions.findNoMatch')}
          </span>}
          <IconButton size="sm" disabled={!total} aria-label={t('sessions.findPrev')} title={t('sessions.findPrev') + ' (Shift+Enter)'} onClick={() => onStep(-1)} icon={<Icon name="arrowUp" size={14} />} />
          <IconButton size="sm" disabled={!total} aria-label={t('sessions.findNext')} title={t('sessions.findNext') + ' (Enter)'} onClick={() => onStep(1)} icon={<Icon name="arrowDown" size={14} />} />
        </div>}
        <IconButton size="sm" className={styles.close} aria-label={t('common.dialog.close')} title={t('common.dialog.close') + ' (Esc)'} onClick={onClose} icon={<Icon name="close" size={14} />} />
      </div>

      {all && searching && <>
        <div className={styles.results} ref={listRef} data-cross-find-results="">
          {results?.truncated && <p className={styles.note}>{t('sessions.findCrossTruncated', { shown: results.shownMatches })}</p>}
          {groups.map(group => (
            <div className={styles.group} key={group.sessionId} data-cross-group={group.sessionId}>
              <header className={styles.groupHead}>
                <ToolIcon toolId={group.toolId} size={14} />
                <strong title={group.title}>{group.title}</strong>
                {group.directory && <span title={displayPath(group.directory)}>{paths.get(group.directory)}</span>}
                {group.totalMatches > 1 && <span className={styles.count}>{group.totalMatches}</span>}
              </header>
              <ul>
                {group.matches.map((hit, hitIndex) => {
                  const end = hit.matchStart + hit.matchLength;
                  return <li key={`${hit.itemId}:${hit.occurrence}:${hitIndex}`}>
                    <button
                      type="button" className={styles.hit} title={hit.snippet} aria-label={hit.snippet}
                      data-cross-hit={`${hit.sessionId}:${hit.itemId}`}
                      onClick={() => jump(hit)}
                    >
                      <span className={styles.before}><bdi>{hit.snippet.slice(0, hit.matchStart)}</bdi></span>
                      <mark>{hit.snippet.slice(hit.matchStart, end)}</mark>
                      <span>{hit.snippet.slice(end)}</span>
                    </button>
                  </li>;
                })}
              </ul>
            </div>
          ))}
        </div>
        <footer className={styles.footer}>
          <span role="status" data-empty={!results?.totalMatches || undefined}>{results?.totalMatches
            ? t('sessions.findCrossSummary', { sessions: results.matchedSessionCount, matches: results.totalMatches })
            : t('sessions.findCrossEmpty')}</span>
          {onOpenRecords && <button
            type="button" title={t('sessions.findCrossOfflineHint')}
            onClick={() => { onClose(); onOpenRecords(); }}
          >{t('sessions.findCrossOpenRecords')}</button>}
        </footer>
      </>}
    </div>
  </div>;
}
